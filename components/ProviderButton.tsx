/**
 * One "Continue with X" control on the login page.
 *
 * It is an `<a>`, not a `<button>` with `fetch()`, and that is not a style
 * choice: OAuth needs a full top-level navigation. The provider has to render
 * its own consent screen on its own origin and set its own cookies — an XHR
 * would be blocked by CORS and could not show their UI even if it weren't.
 *
 * When a provider has no credentials configured it renders disabled with the
 * reason, rather than as a live button that 500s on click.
 *
 * No "use client": there is no state or handler here, so this stays a server
 * component and the page ships no JS for it.
 */
import type { ProviderId } from "@/lib/auth/providers";

/** Brand marks, inline so there is no icon dependency and no extra request. */
function ProviderMark({ provider }: { provider: ProviderId }) {
  if (provider === "github") {
    return (
      <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
      </svg>
    );
  }

  // Google's mark must keep its four brand colors, so it ignores currentColor.
  return (
    <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#4285F4" d="M45.12 24.5c0-1.56-.14-3.06-.4-4.5H24v8.51h11.84c-.51 2.75-2.06 5.08-4.39 6.64l7.08 5.49c4.13-3.81 6.59-9.42 6.59-16.14z" />
      <path fill="#34A853" d="M24 46c5.94 0 10.92-1.97 14.53-5.33l-7.08-5.49c-1.97 1.32-4.49 2.1-7.45 2.1-5.73 0-10.58-3.87-12.31-9.07l-7.3 5.65C7.96 41.07 15.4 46 24 46z" />
      <path fill="#FBBC05" d="M11.69 28.21c-.44-1.32-.69-2.73-.69-4.21s.25-2.89.69-4.21l-7.3-5.65C2.86 17.09 2 20.45 2 24s.86 6.91 2.39 9.86l7.3-5.65z" />
      <path fill="#EA4335" d="M24 10.75c3.23 0 6.13 1.11 8.41 3.29l6.38-6.38C34.91 4.18 29.93 2 24 2 15.4 2 7.96 6.93 4.39 14.14l7.3 5.65C13.42 14.62 18.27 10.75 24 10.75z" />
    </svg>
  );
}

interface ProviderButtonProps {
  provider: ProviderId;
  label: string;
  /** Where clicking goes — /api/auth/:provider, carrying ?returnTo. */
  href: string;
  /** False when the provider's client id/secret are missing from the env. */
  configured: boolean;
  /** Which env vars to set, shown when not configured. */
  envVars: string;
}

// The global `:focus-visible { outline: none }` in globals.css means an outline
// ring would be invisible here, so focus uses a box-shadow ring instead — a
// sign-in page is the last place to leave keyboard users without a focus cue.
const shared =
  "flex w-full items-center justify-center gap-2.5 rounded-md px-3 py-2.5 text-sm font-medium transition-colors focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 focus-visible:ring-offset-white dark:focus-visible:ring-offset-neutral-950";

export default function ProviderButton({
  provider,
  label,
  href,
  configured,
  envVars,
}: ProviderButtonProps) {
  if (!configured) {
    return (
      <div>
        <span
          aria-disabled="true"
          className={`${shared} cursor-not-allowed border border-[color:var(--line)] text-neutral-500 opacity-60 dark:text-neutral-400`}
        >
          <ProviderMark provider={provider} />
          Continue with {label}
        </span>
        <p className="mt-1.5 text-xs text-neutral-600 dark:text-neutral-400">
          Not configured — set <code>{envVars}</code>.
        </p>
      </div>
    );
  }

  return (
    <a
      href={href}
      className={`${shared} border border-[color:var(--line)] hover:bg-neutral-100 dark:hover:bg-neutral-800`}
    >
      <ProviderMark provider={provider} />
      Continue with {label}
    </a>
  );
}
