/**
 * Signed-cookie sessions and the small crypto bits OAuth needs.
 *
 * There is no database here, so a session IS the cookie: a JSON payload plus an
 * HMAC-SHA256 of it, both base64url. The server can verify a cookie it issued
 * without storing anything; it cannot be forged without `AUTH_SECRET`.
 *
 *   seal({...}, ttl)  ─▶  "<base64url payload>.<base64url signature>"
 *   unseal(token)     ─▶  the payload, or null if tampered with / expired
 *
 * The same seal/unseal pair carries two different things:
 *   - the session        (who is signed in)        → `SESSION_COOKIE`, 7 days
 *   - the OAuth handoff  (state + PKCE verifier)   → `OAUTH_TX_COOKIE`, 10 min
 *
 * Trade-off worth knowing: a sealed session cannot be revoked server-side
 * before it expires. Swap the payload for a session id + a store when that
 * matters.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE = "polyglot_session";
export const OAUTH_TX_COOKIE = "polyglot_oauth_tx";

export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days
export const OAUTH_TX_TTL_SECONDS = 60 * 10; // 10 minutes — one redirect round-trip

/** The signed-in user, as stored in the session cookie and served by /api/auth/session. */
export interface SessionUser {
  /** Provider-scoped id, e.g. "github:1234". Unique across providers. */
  id: string;
  provider: string;
  name: string | null;
  email: string | null;
  avatar: string | null;
}

/** What we stash in a cookie while the user is away at the provider. */
export interface OAuthTransaction {
  provider: string;
  /** CSRF token echoed back by the provider as ?state=. */
  state: string;
  /** PKCE code_verifier, when the provider supports PKCE. */
  verifier: string | null;
  /** Where to send the browser after a successful login. Always a local path. */
  returnTo: string;
}

interface Envelope<T> {
  d: T;
  /** Expiry, seconds since epoch. */
  exp: number;
}

/**
 * The signing key. Deliberately throws rather than falling back to a default:
 * a predictable secret would make every session forgeable.
 */
function secret(): Buffer {
  const value = process.env.AUTH_SECRET;
  if (!value || value.length < 16) {
    throw new Error(
      "AUTH_SECRET is missing or too short (need >= 16 chars). Generate one with: openssl rand -hex 32",
    );
  }
  return Buffer.from(value, "utf8");
}

const toB64Url = (buf: Buffer): string => buf.toString("base64url");

function sign(payload: string): string {
  return toB64Url(createHmac("sha256", secret()).update(payload).digest());
}

/** Wrap `data` in an expiring envelope and sign it. */
export function seal<T>(data: T, ttlSeconds: number): string {
  const envelope: Envelope<T> = {
    d: data,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  };
  const payload = toB64Url(Buffer.from(JSON.stringify(envelope), "utf8"));
  return `${payload}.${sign(payload)}`;
}

/** Verify + decode a sealed token. Returns null on any problem — never throws on bad input. */
export function unseal<T>(token: string | undefined | null): T | null {
  if (!token) return null;

  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;

  const payload = token.slice(0, dot);
  const provided = Buffer.from(token.slice(dot + 1), "base64url");

  let expected: Buffer;
  try {
    expected = Buffer.from(sign(payload), "base64url");
  } catch {
    return null;
  }

  // Length check first: timingSafeEqual throws on a length mismatch.
  if (provided.length !== expected.length) return null;
  if (!timingSafeEqual(provided, expected)) return null;

  try {
    const envelope = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8"),
    ) as Envelope<T>;
    if (typeof envelope.exp !== "number") return null;
    if (envelope.exp < Math.floor(Date.now() / 1000)) return null;
    return envelope.d;
  } catch {
    return null;
  }
}

/** A URL-safe random string, for `state` and the PKCE verifier. */
export function randomToken(bytes = 32): string {
  return toB64Url(randomBytes(bytes));
}

/** PKCE S256: challenge = base64url(sha256(verifier)). */
export function pkceChallenge(verifier: string): string {
  return toB64Url(createHash("sha256").update(verifier).digest());
}

// ---- cookies ------------------------------------------------------------
// Hand-rolled rather than going through next/headers, so a route handler can
// attach cookies to a plain `Response` (including a 302) in one place.

export function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;

  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 1) continue;
    const name = part.slice(0, eq).trim();
    if (!name || name in out) continue; // first wins
    out[name] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return out;
}

interface CookieOptions {
  maxAge: number;
  path?: string;
  sameSite?: "Lax" | "Strict" | "None";
}

/**
 * `Secure` only outside development, so the flow still works over plain
 * http://localhost. SameSite=Lax is required for the OAuth cookie: the
 * callback arrives as a cross-site top-level navigation from the provider,
 * which Strict would drop.
 */
export function serializeCookie(
  name: string,
  value: string,
  { maxAge, path = "/", sameSite = "Lax" }: CookieOptions,
): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${path}`,
    `Max-Age=${maxAge}`,
    `SameSite=${sameSite}`,
    "HttpOnly",
  ];
  if (process.env.NODE_ENV === "production") parts.push("Secure");
  return parts.join("; ");
}

/** An expired, empty cookie — tells the browser to drop it. */
export function clearCookie(name: string, path = "/"): string {
  return serializeCookie(name, "", { maxAge: 0, path });
}

export const readSession = (request: Request): SessionUser | null =>
  unseal<SessionUser>(parseCookies(request.headers.get("cookie"))[SESSION_COOKIE]);

/** Constant-time string compare, for `state` and other tokens. */
export function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
