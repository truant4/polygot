/**
 * GET /api/auth/:provider  →  302 to the provider's consent screen
 *
 * Step 1 of the Authorization Code flow, for every provider in the catalog
 * (`github`, `google`). Nothing provider-specific lives here — the differences
 * are all data in `lib/auth/providers.ts`, which is why one dynamic route
 * covers both and a third provider needs no new file.
 *
 * What it does:
 *   - mints `state` (CSRF) and, where supported, a PKCE `code_verifier`
 *   - seals both into a short-lived HttpOnly cookie, so the callback can check
 *     that the response belongs to a flow THIS browser started
 *   - sends the browser to the provider
 *
 *   ?returnTo=/some/path   where to land after login (local paths only)
 */
import {
  OAUTH_TX_COOKIE,
  OAUTH_TX_TTL_SECONDS,
  type OAuthTransaction,
  pkceChallenge,
  randomToken,
  seal,
  serializeCookie,
} from "@/lib/auth/session";
import { credentials, getProvider } from "@/lib/auth/providers";
import { baseUrl, callbackUrl, providerList, safeReturnTo } from "@/lib/auth/urls";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ provider: string }> },
) {
  const { provider: requested } = await params;

  const provider = getProvider(requested);
  if (!provider) {
    return Response.json(
      { error: `Unknown auth provider "${requested}". Available: ${providerList()}.` },
      { status: 404 },
    );
  }

  const returnTo = safeReturnTo(new URL(request.url).searchParams.get("returnTo"));

  let clientId: string;
  try {
    ({ clientId } = credentials(provider));
  } catch (error) {
    // Only a browser navigation reaches this route, so an unconfigured
    // provider goes back to /login (which renders it disabled, with the env
    // vars to set) rather than showing the visitor a JSON 500.
    console.error(`[auth] cannot start sign-in: ${(error as Error).message}`);
    const url = new URL("/login", baseUrl(request));
    url.searchParams.set("error", "config");
    if (returnTo !== "/") url.searchParams.set("returnTo", returnTo);
    return new Response(null, {
      status: 302,
      headers: { Location: url.toString(), "Cache-Control": "no-store" },
    });
  }

  const state = randomToken();
  const verifier = provider.usesPkce ? randomToken() : null;
  const redirectUri = callbackUrl(request, provider.id);

  const authorize = new URL(provider.authorizeUrl);
  authorize.searchParams.set("response_type", "code");
  authorize.searchParams.set("client_id", clientId);
  authorize.searchParams.set("redirect_uri", redirectUri);
  authorize.searchParams.set("scope", provider.scope);
  authorize.searchParams.set("state", state);
  for (const [key, value] of Object.entries(provider.authorizeParams ?? {})) {
    authorize.searchParams.set(key, value);
  }
  if (verifier) {
    authorize.searchParams.set("code_challenge", pkceChallenge(verifier));
    authorize.searchParams.set("code_challenge_method", "S256");
  }

  const transaction: OAuthTransaction = { provider: provider.id, state, verifier, returnTo };

  return new Response(null, {
    status: 302,
    headers: {
      Location: authorize.toString(),
      // Scoped to /api/auth: this cookie is of no use to the rest of the app.
      "Set-Cookie": serializeCookie(
        OAUTH_TX_COOKIE,
        seal(transaction, OAUTH_TX_TTL_SECONDS),
        { maxAge: OAUTH_TX_TTL_SECONDS, path: "/api/auth" },
      ),
      "Cache-Control": "no-store",
    },
  });
}
