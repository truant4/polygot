/**
 * The OAuth provider catalog — ONE source of truth, same idea as the language
 * catalog in `lib/core/languages.ts`.
 *
 * Every provider describes the three things that differ between them:
 *   1. the two URLs (where to send the user, where to trade the code for a token)
 *   2. the scopes to ask for
 *   3. how to turn its own user JSON into our `OAuthProfile`
 *
 * Everything else — CSRF `state`, PKCE, cookies, redirects — is identical for
 * all providers and lives in the route handlers, which is why `[provider]` is a
 * single dynamic route rather than one route per provider. Adding a provider is
 * one entry here and two env vars; no new route files.
 *
 * Authorization Code flow, with PKCE where the provider supports it (Google
 * does; GitHub's OAuth Apps do not, so `state` alone carries the CSRF defense
 * there). The client secret never leaves the server.
 */

export const PROVIDER_IDS = ["github", "google"] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

/** A provider's user, normalized. Becomes the session payload. */
export interface OAuthProfile {
  /** The provider's own id for this user, as a string. */
  id: string;
  name: string | null;
  email: string | null;
  avatar: string | null;
}

export interface ProviderConfig {
  id: ProviderId;
  label: string;
  authorizeUrl: string;
  tokenUrl: string;
  scope: string;
  /** Does this provider accept PKCE (code_challenge / code_verifier)? */
  usesPkce: boolean;
  /** Extra query params for the authorize redirect. */
  authorizeParams?: Record<string, string>;
  /** Env var names holding the credentials. */
  clientIdEnv: string;
  clientSecretEnv: string;
  /** Provider user JSON → `OAuthProfile`. */
  fetchProfile(accessToken: string): Promise<OAuthProfile>;
}

/** Thrown for anything that went wrong talking to a provider. */
export class OAuthError extends Error {
  constructor(
    message: string,
    /** What to send the client. 400 = the request/config is wrong, 502 = the provider misbehaved. */
    readonly status: number = 502,
  ) {
    super(message);
    this.name = "OAuthError";
  }
}

/**
 * A generic client name. Deliberately not anything identifying the user or
 * this deployment — GitHub requires *a* User-Agent, not a truthful one.
 */
const USER_AGENT = "polyglot-oauth";

async function providerJson(url: string, accessToken: string, extraHeaders: Record<string, string> = {}) {
  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "User-Agent": USER_AGENT,
      ...extraHeaders,
    },
    // These are per-user responses; never let a cache hand one user another's profile.
    cache: "no-store",
  });

  if (!response.ok) {
    throw new OAuthError(`Provider returned ${response.status} for ${new URL(url).host}.`);
  }
  return response.json() as Promise<Record<string, unknown>>;
}

const asString = (v: unknown): string | null =>
  typeof v === "string" && v.length > 0 ? v : null;

export const PROVIDERS: Record<ProviderId, ProviderConfig> = {
  github: {
    id: "github",
    label: "GitHub",
    authorizeUrl: "https://github.com/login/oauth/authorize",
    tokenUrl: "https://github.com/login/oauth/access_token",
    // read:user for the profile; user:email because a user's primary address
    // is often private and absent from /user.
    scope: "read:user user:email",
    usesPkce: false,
    clientIdEnv: "GITHUB_CLIENT_ID",
    clientSecretEnv: "GITHUB_CLIENT_SECRET",

    async fetchProfile(accessToken) {
      const user = await providerJson("https://api.github.com/user", accessToken, {
        Accept: "application/vnd.github+json",
      });

      let email = asString(user.email);

      // /user hides the address when the user marked it private; ask explicitly.
      if (!email) {
        try {
          const emails = (await providerJson(
            "https://api.github.com/user/emails",
            accessToken,
            { Accept: "application/vnd.github+json" },
          )) as unknown as Array<{ email?: string; primary?: boolean; verified?: boolean }>;

          if (Array.isArray(emails)) {
            const best =
              emails.find((e) => e.primary && e.verified) ??
              emails.find((e) => e.verified);
            email = asString(best?.email);
          }
        } catch {
          // Not fatal — a session without an email address is still a session.
        }
      }

      if (user.id === undefined || user.id === null) {
        throw new OAuthError("GitHub profile had no id.");
      }

      return {
        id: String(user.id),
        name: asString(user.name) ?? asString(user.login),
        email,
        avatar: asString(user.avatar_url),
      };
    },
  },

  google: {
    id: "google",
    label: "Google",
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    scope: "openid email profile",
    usesPkce: true,
    // No refresh token: this is a sign-in, not ongoing API access, so there is
    // nothing to refresh and no long-lived grant to store.
    authorizeParams: { access_type: "online", prompt: "select_account" },
    clientIdEnv: "GOOGLE_CLIENT_ID",
    clientSecretEnv: "GOOGLE_CLIENT_SECRET",

    async fetchProfile(accessToken) {
      const user = await providerJson(
        "https://openidconnect.googleapis.com/v1/userinfo",
        accessToken,
      );

      const sub = asString(user.sub);
      if (!sub) throw new OAuthError("Google profile had no sub.");

      return {
        id: sub,
        name: asString(user.name),
        // Only trust a verified address — an unverified one proves nothing
        // about who owns it.
        email: user.email_verified === true ? asString(user.email) : null,
        avatar: asString(user.picture),
      };
    },
  },
};

export function isProviderId(value: string): value is ProviderId {
  return (PROVIDER_IDS as readonly string[]).includes(value);
}

export const getProvider = (id: string): ProviderConfig | undefined =>
  isProviderId(id) ? PROVIDERS[id] : undefined;

/**
 * Is this provider usable? The non-throwing counterpart to `credentials`, so
 * the login page can render a disabled button with a reason instead of a live
 * one that 500s on click.
 */
export const isConfigured = (provider: ProviderConfig): boolean =>
  Boolean(process.env[provider.clientIdEnv] && process.env[provider.clientSecretEnv]);

/** Credentials, read at request time so a missing one is a clear 500, not a boot crash. */
export function credentials(provider: ProviderConfig): { clientId: string; clientSecret: string } {
  const clientId = process.env[provider.clientIdEnv];
  const clientSecret = process.env[provider.clientSecretEnv];

  if (!clientId || !clientSecret) {
    throw new OAuthError(
      `${provider.label} is not configured. Set ${provider.clientIdEnv} and ${provider.clientSecretEnv}.`,
      500,
    );
  }
  return { clientId, clientSecret };
}

/**
 * Trade the one-time `code` for an access token. POST with the secret in the
 * body, over the back channel — the browser never sees this exchange.
 */
export async function exchangeCode(
  provider: ProviderConfig,
  { code, redirectUri, verifier }: { code: string; redirectUri: string; verifier: string | null },
): Promise<string> {
  const { clientId, clientSecret } = credentials(provider);

  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id: clientId,
    client_secret: clientSecret,
  });
  if (provider.usesPkce && verifier) body.set("code_verifier", verifier);

  const response = await fetch(provider.tokenUrl, {
    method: "POST",
    headers: {
      // GitHub defaults to form-encoded output; this asks both providers for JSON.
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": USER_AGENT,
    },
    body,
    cache: "no-store",
  });

  if (!response.ok) {
    throw new OAuthError(`${provider.label} token exchange failed (${response.status}).`);
  }

  const payload = (await response.json()) as {
    access_token?: string;
    error?: string;
    error_description?: string;
  };

  // GitHub reports failures as HTTP 200 with an `error` field.
  if (payload.error) {
    throw new OAuthError(
      `${provider.label} token exchange failed: ${payload.error_description ?? payload.error}`,
    );
  }
  if (!payload.access_token) {
    throw new OAuthError(`${provider.label} returned no access token.`);
  }
  return payload.access_token;
}
