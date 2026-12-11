/**
 * POST /api/auth/logout  →  302 back, session cookie cleared
 *
 * POST, not GET, and that matters: a GET logout can be fired by anything that
 * loads a URL — an <img src>, a link prefetch, a chat-app preview crawler —
 * so users get mysteriously signed out.
 *
 * Posted as a plain HTML form (see components/SiteHeader), so signing out
 * needs no JavaScript. Also answers JSON for programmatic callers, chosen by
 * the Accept header.
 *
 * There is nothing to revoke server-side: the session IS the cookie, so
 * clearing it IS the logout. The provider's own session is untouched — this
 * signs you out of Polyglot, not out of GitHub or Google.
 */
import { SESSION_COOKIE, clearCookie } from "@/lib/auth/session";
import { baseUrl, safeReturnTo } from "@/lib/auth/urls";

/**
 * Reject cross-site posts. The session cookie is SameSite=Lax so a cross-site
 * POST wouldn't carry it, but the RESPONSE's Set-Cookie would still land and
 * sign the user out — an annoyance attack, cheap to close.
 *
 * Checked only when the browser tells us: a header that is absent proves
 * nothing, and failing closed there would break sign-out on clients that
 * don't send it.
 */
function isCrossSite(request: Request): boolean {
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return true;

  const origin = request.headers.get("origin");
  if (origin && origin !== baseUrl(request)) return true;

  return false;
}

export async function POST(request: Request) {
  if (isCrossSite(request)) {
    return Response.json({ error: "Cross-site sign-out refused." }, { status: 403 });
  }

  const cleared = clearCookie(SESSION_COOKIE);

  // A form post sends returnTo in the body; a fetch caller may use the query.
  let returnTo = new URL(request.url).searchParams.get("returnTo");
  const contentType = request.headers.get("content-type") ?? "";
  if (contentType.includes("application/x-www-form-urlencoded")) {
    try {
      returnTo = ((await request.formData()).get("returnTo") as string | null) ?? returnTo;
    } catch {
      // Keep the query value; a bad body shouldn't block signing out.
    }
  }

  // Programmatic callers get JSON; a browser form gets sent back where it was.
  if (!(request.headers.get("accept") ?? "").includes("text/html")) {
    return Response.json(
      { ok: true },
      { headers: { "Set-Cookie": cleared, "Cache-Control": "no-store" } },
    );
  }

  return new Response(null, {
    status: 303, // 303 so the browser follows with GET, not another POST.
    headers: {
      Location: new URL(safeReturnTo(returnTo), baseUrl(request)).toString(),
      "Set-Cookie": cleared,
      "Cache-Control": "no-store",
    },
  });
}
