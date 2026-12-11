/**
 * Where the browser gets sent — the two URL decisions in the flow.
 *
 * `callbackUrl` must produce the EXACT string registered with the provider;
 * both GitHub and Google reject a redirect_uri that doesn't match what their
 * app settings list, character for character.
 *
 * `safeReturnTo` exists because a `?returnTo=` we hand to `Location:` is an
 * open-redirect hole if it can point off-site: an attacker links to
 * /api/auth/github?returnTo=https://evil.example, the user signs in for real,
 * and lands on the attacker's page trusting it. So: local paths only.
 */
import { PROVIDER_IDS, type ProviderId } from "./providers";

/**
 * The app's own origin. Behind a proxy or on a platform that terminates TLS,
 * `request.url` can report the internal origin (wrong scheme or host), which
 * would produce a redirect_uri the provider rejects — set AUTH_BASE_URL there.
 */
export function baseUrl(request: Request): string {
  const configured = process.env.AUTH_BASE_URL;
  if (configured) return configured.replace(/\/+$/, "");
  return new URL(request.url).origin;
}

export const callbackUrl = (request: Request, provider: ProviderId): string =>
  `${baseUrl(request)}/api/auth/${provider}/callback`;

/**
 * Accept only a path on this site. Rejects absolute URLs, protocol-relative
 * "//host" and "/\host" (which browsers also treat as protocol-relative), and
 * anything with a newline that could smuggle a second header.
 */
export function safeReturnTo(raw: string | null | undefined): string {
  if (!raw) return "/";
  if (!raw.startsWith("/")) return "/";
  if (raw.startsWith("//") || raw.startsWith("/\\")) return "/";
  if (/[\r\n]/.test(raw)) return "/";
  return raw;
}

/** For the 404 body, so a typo tells you what IS available. */
export const providerList = (): string => PROVIDER_IDS.join(", ");
