/**
 * Layout for the app proper — everything that wears the site chrome.
 *
 * A route group `(app)` rather than putting the header in the root layout:
 * the parentheses mean the folder adds no URL segment (the converter is still
 * `/`), but it gives the pages inside a layout of their own. /login sits
 * outside the group, so the sign-in page stays a clean centered card with no
 * header offering to sign you in while you're signing in.
 *
 * The flex column plus `min-h-0` on the content is what lets the converter
 * fill the remaining height below the header instead of pushing the page into
 * a scroll — it's a full-height two-pane view (see the page's `md:h-full`).
 */
import type { ReactNode } from "react";
import SiteHeader from "@/components/SiteHeader";

export default function AppLayout({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col md:h-dvh md:overflow-hidden">
      <SiteHeader />
      <div className="flex min-h-0 flex-1 flex-col">{children}</div>
    </div>
  );
}
