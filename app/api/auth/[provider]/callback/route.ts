/**
 * GET /api/auth/:provider/callback  →  302 back into the app, signed in
 *
 * Step 2 of the flow. The provider sends the browser here with `?code=&state=`.
 * In order:
 *
 *   1. surface a provider-reported error (user clicked "Cancel")
 *   2. open the sealed cookie from step 1 — no cookie means this browser never
 *      started a flow, so the response is unsolicited
 *   3. check `state` matches, in constant time (the CSRF check)
 *   4. trade `code` + the PKCE verifier for an access token, server-to-server
 *   5. read the profile, seal it into the session cookie, drop the handoff cookie
 *
 * The access token is used once, here, and never stored: this is a sign-in, not
 * an API integration, so there is nothing to keep.
 */
import {
  OAUTH_TX_COOKIE,
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  type OAuthTransaction,
  type SessionUser,
  clearCookie,
  constantTimeEqual,
  parseCookies,
  seal,
  serializeCookie,
  unseal,
} from "@/lib/auth/session";
import { OAuthError, exchangeCode, getProvider } from "@/lib/auth/providers";
import { baseUrl, callbackUrl, providerList } from "@/lib/auth/urls";

/** The codes /login knows how to phrase. Keep them in step with ERRORS there. */
type FailureCode = "denied" | "state" | "provider" | "config";

/**
 * Failures land back on /login carrying a short code — not a JSON body. The
 * only thing that ever reaches this route is a browser following a redirect
 * from GitHub or Google, and handing that browser raw JSON is a dead end.
 *
 * The provider's own error text is logged, never put in the URL: it is
 * attacker-influencable, and reflecting it onto the page would be an
 * injection vector dressed up as a helpful message.
 *
 * Every failure also clears the handoff cookie, so a stale one can't be retried.
 */
function fail(
  request: Request,
  code: FailureCode,
  detail: string,
  returnTo?: string,
) {
  console.error(`[auth] sign-in failed (${code}): ${detail}`);

  const url = new URL("/login", baseUrl(request));
  url.searchParams.set("error", code);
  if (returnTo && returnTo !== "/") url.searchParams.set("returnTo", returnTo);

  return new Response(null, {
    status: 302,
    headers: {
      Location: url.toString(),
      "Set-Cookie": clearCookie(OAUTH_TX_COOKIE, "/api/auth"),
      "Cache-Control": "no-store",
    },
  });
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ provider: string }> },
) {
  const { provider: requested } = await params;

  const provider = getProvider(requested);
  // Stays JSON: a bad provider in the path is a malformed request or a typo in
  // config, not a user whose sign-in failed. /login couldn't say anything useful.
  if (!provider) {
    return Response.json(
      { error: `Unknown auth provider "${requested}". Available: ${providerList()}.` },
      { status: 404 },
    );
  }

  const query = new URL(request.url).searchParams;

  // The user declined, or the provider rejected the request outright.
  const providerError = query.get("error");
  if (providerError) {
    return fail(
      request,
      providerError === "access_denied" ? "denied" : "provider",
      `${provider.label} returned ${providerError}: ${query.get("error_description") ?? "(no description)"}`,
    );
  }

  const code = query.get("code");
  const state = query.get("state");
  if (!code || !state) {
    return fail(request, "state", "callback arrived without ?code or ?state");
  }

  const transaction = unseal<OAuthTransaction>(
    parseCookies(request.headers.get("cookie"))[OAUTH_TX_COOKIE],
  );
  if (!transaction) {
    return fail(request, "state", "no pending sign-in cookie — absent, tampered with, or expired");
  }
  if (transaction.provider !== provider.id) {
    return fail(
      request,
      "state",
      `cookie was started for ${transaction.provider}, callback was ${provider.id}`,
      transaction.returnTo,
    );
  }
  if (!constantTimeEqual(transaction.state, state)) {
    return fail(request, "state", "state did not match the pending sign-in", transaction.returnTo);
  }

  let user: SessionUser;
  try {
    const accessToken = await exchangeCode(provider, {
      code,
      // Must be byte-identical to the redirect_uri sent in step 1.
      redirectUri: callbackUrl(request, provider.id),
      verifier: transaction.verifier,
    });

    const profile = await provider.fetchProfile(accessToken);

    user = {
      // Namespaced so a GitHub id and a Google id can never collide.
      id: `${provider.id}:${profile.id}`,
      provider: provider.id,
      name: profile.name,
      email: profile.email,
      avatar: profile.avatar,
    };
  } catch (error) {
    // A 500 from OAuthError means OUR config is wrong (missing credentials);
    // anything else means the provider leg failed.
    const isConfig = error instanceof OAuthError && error.status === 500;
    return fail(
      request,
      isConfig ? "config" : "provider",
      (error as Error).message,
      transaction.returnTo,
    );
  }

  const headers = new Headers({
    Location: new URL(transaction.returnTo, baseUrl(request)).toString(),
    "Cache-Control": "no-store",
  });
  headers.append(
    "Set-Cookie",
    serializeCookie(SESSION_COOKIE, seal(user, SESSION_TTL_SECONDS), {
      maxAge: SESSION_TTL_SECONDS,
    }),
  );
  headers.append("Set-Cookie", clearCookie(OAUTH_TX_COOKIE, "/api/auth"));

  return new Response(null, { status: 302, headers });
}
