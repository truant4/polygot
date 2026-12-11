/**
 * GET /api/auth/session  →  { user } | { user: null }
 *
 * Who is signed in, according to the session cookie. The UI calls this on load
 * to decide what to render; `{ user: null }` is a 200, not a 401 — "nobody is
 * signed in" is a normal answer to this question, not a failure.
 *
 * Verification is local: the cookie is HMAC-checked and its expiry read, with
 * no database and no call to the provider. `readSession` returns null for a
 * cookie that is missing, tampered with, or past its expiry.
 */
import { readSession } from "@/lib/auth/session";

export function GET(request: Request) {
  return Response.json(
    { user: readSession(request) },
    // Per-user and cookie-derived: must never be cached by a CDN or the browser.
    { headers: { "Cache-Control": "no-store, private" } },
  );
}
