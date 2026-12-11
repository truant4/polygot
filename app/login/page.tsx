/**
 * /login — the sign-in page.
 *
 * A server component, deliberately: it reads the session cookie during the
 * render, so a signed-in visitor never sees a "signed out" flash while a
 * client-side /api/auth/session call is in flight. Nothing here is
 * interactive — the provider controls are plain links (see ProviderButton) —
 * so the page ships no JavaScript of its own.
 *
 * The buttons are generated from the provider catalog, so a provider added in
 * `lib/auth/providers.ts` appears here with no change to this file, the same
 * way a new language appears in the pickers.
 *
 *   ?returnTo=/path   where to land after signing in (local paths only)
 *   ?error=<code>     set by the OAuth callback when a sign-in fails
 */
import type { Metadata } from "next";
import Link from "next/link";
import { cookies } from "next/headers";
import Initials from "@/components/Initials";
import ProviderButton from "@/components/ProviderButton";
import { PROVIDERS, PROVIDER_IDS, isConfigured } from "@/lib/auth/providers";
import { SESSION_COOKIE, type SessionUser, unseal } from "@/lib/auth/session";
import { safeReturnTo } from "@/lib/auth/urls";

export const metadata: Metadata = {
  title: "Sign in — Polyglot",
};

/**
 * The callback reports failures as a short code, never raw provider text:
 * provider strings are attacker-influencable and would be reflected onto this
 * page. The detail goes to the server log instead.
 */
const ERRORS: Record<string, string> = {
  denied: "You cancelled the sign-in, so nothing happened.",
  state: "That sign-in didn't start here, or it expired. Please try again.",
  provider: "The provider couldn't complete the sign-in. Please try again.",
  config: "That provider isn't configured on this server.",
};
const FALLBACK_ERROR = "Sign-in didn't complete. Please try again.";

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const first = (value: string | string[] | undefined): string | null =>
    Array.isArray(value) ? (value[0] ?? null) : (value ?? null);

  const returnTo = safeReturnTo(first(params.returnTo));
  const errorCode = first(params.error);
  const errorMessage = errorCode ? (ERRORS[errorCode] ?? FALLBACK_ERROR) : null;

  // Verified locally against AUTH_SECRET — no database, no provider round-trip.
  const store = await cookies();
  const user = unseal<SessionUser>(store.get(SESSION_COOKIE)?.value);

  return (
    <main className="flex min-h-dvh items-center justify-center px-4 py-10">
      <div className="w-full max-w-sm">
        {/* The wordmark is the only way off this page now that the opt-out
            link is gone — /login sits outside the (app) route group, so it
            has no site header to navigate from. */}
        <p className="text-center">
          <Link
            href="/"
            className="text-sm font-semibold tracking-tight text-neutral-600 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100"
          >
            Polyglot
          </Link>
        </p>

        <h1 className="mt-5 text-center text-xl font-semibold tracking-tight">
          {user ? "You're signed in" : "Sign in"}
        </h1>

        {errorMessage && (
          /* role="alert" so it is announced: it appears on load, after the
             redirect back from the provider, not in response to a click. */
          <div
            role="alert"
            className="mt-5 rounded-md border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200"
          >
            {errorMessage}
          </div>
        )}

        <div className="mt-6 rounded-lg border border-[color:var(--line)] p-5">
          {user ? (
            <div className="flex items-center gap-3">
              <Initials user={user} />
              <div className="min-w-0">
                <p className="truncate text-sm font-medium">{user.name ?? "Signed in"}</p>
                <p className="truncate text-xs text-neutral-600 dark:text-neutral-400">
                  {user.email ?? `via ${PROVIDERS[user.provider as keyof typeof PROVIDERS]?.label ?? user.provider}`}
                </p>
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              {PROVIDER_IDS.map((id) => {
                const provider = PROVIDERS[id];
                const href = `/api/auth/${id}?returnTo=${encodeURIComponent(returnTo)}`;
                return (
                  <ProviderButton
                    key={id}
                    provider={id}
                    label={provider.label}
                    href={href}
                    configured={isConfigured(provider)}
                    envVars={`${provider.clientIdEnv}, ${provider.clientSecretEnv}`}
                  />
                );
              })}
            </div>
          )}
        </div>

        {/* Only when signed in: this is the next step in a finished flow, not
            a way to skip signing in. */}
        {user && (
          <p className="mt-5 text-center text-sm">
            <Link
              href={returnTo}
              className="text-indigo-700 underline underline-offset-2 hover:text-indigo-600 dark:text-indigo-400 dark:hover:text-indigo-300"
            >
              Continue to the converter
            </Link>
          </p>
        )}
      </div>
    </main>
  );
}
