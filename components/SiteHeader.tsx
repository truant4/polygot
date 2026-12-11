/**
 * The app's top bar: product name on the left, auth state on the right.
 *
 * A server component that reads the session cookie during the render, so the
 * header is correct in the first paint — no "Sign in" flashing to "Ada L" a
 * moment later, and no client-side /api/auth/session round-trip. That is why
 * it lives in a layout rather than inside the converter page, which is a
 * client component and so can't read cookies.
 *
 * Signing out is a real <form method="post">, not a link or an onClick: it
 * needs POST (a GET logout fires from any <img> or link prefetch), and as a
 * form it works with no JavaScript at all.
 */
import Link from "next/link";
import { cookies } from "next/headers";
import Initials from "./Initials";
import { SESSION_COOKIE, type SessionUser, unseal } from "@/lib/auth/session";

export default async function SiteHeader() {
  const store = await cookies();
  const user = unseal<SessionUser>(store.get(SESSION_COOKIE)?.value);

  // Matches the control styling in Toolbar/CodePane. The focus ring is a
  // box-shadow, not an outline: globals.css disables outlines globally.
  const control =
    "rounded-md border border-[color:var(--line)] px-2.5 py-1 text-xs font-medium hover:bg-neutral-100 dark:hover:bg-neutral-800 focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 focus-visible:ring-offset-white dark:focus-visible:ring-offset-neutral-950";

  return (
    <header className="flex shrink-0 items-center justify-between gap-3 border-b border-[color:var(--line)] px-4 py-2 sm:px-6 lg:px-8">
      <Link
        href="/"
        className="text-sm font-semibold tracking-tight hover:text-indigo-700 dark:hover:text-indigo-400"
      >
        Polyglot
      </Link>

      {user ? (
        <div className="flex items-center gap-2.5">
          <Initials user={user} size="sm" />
          <span className="hidden max-w-[12rem] truncate text-xs text-neutral-700 sm:inline dark:text-neutral-300">
            {user.name ?? user.email ?? "Signed in"}
          </span>
          <form method="post" action="/api/auth/logout">
            {/* Where to land afterwards. Server-side validated as a local path. */}
            <input type="hidden" name="returnTo" value="/" />
            <button type="submit" className={control}>
              Sign out
            </button>
          </form>
        </div>
      ) : (
        <Link href="/login" className={control}>
          Sign in
        </Link>
      )}
    </header>
  );
}
