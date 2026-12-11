/**
 * The round initials badge for a signed-in user.
 *
 * Initials rather than the provider's avatar URL: it keeps every page view
 * from pinging a third-party CDN, needs no remote-image configuration, and
 * can't break when a provider rotates its asset hosts. The avatar URL is
 * still in the session if you ever want it.
 */
import type { SessionUser } from "@/lib/auth/session";

const SIZES = {
  sm: "size-7 text-[10px]",
  md: "size-9 text-xs",
} as const;

export default function Initials({
  user,
  size = "md",
}: {
  user: SessionUser;
  size?: keyof typeof SIZES;
}) {
  const source = user.name ?? user.email ?? "?";
  const initials = source
    .split(/[\s@._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]!.toUpperCase())
    .join("");

  return (
    // aria-hidden: the name sits next to it in the DOM, so announcing the
    // initials too would just repeat it.
    <span
      aria-hidden="true"
      className={`flex shrink-0 items-center justify-center rounded-full bg-indigo-600 font-semibold text-white ${SIZES[size]}`}
    >
      {initials || "?"}
    </span>
  );
}
