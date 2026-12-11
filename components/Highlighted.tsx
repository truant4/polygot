/**
 * Renders highlighted code as <span>s. Pure (no hooks) — safe anywhere.
 * Token-type → CSS class mapping; the classes themselves live in globals.css.
 */
import { highlight, type Token } from "@/lib/highlight";
import type { LanguageSpec } from "@/lib/core/languages";

const CLASS: Record<Token["type"], string> = {
  comment: "tok-comment",
  string: "tok-string",
  number: "tok-number",
  keyword: "tok-keyword",
  fn: "tok-fn",
  plain: "",
};

export default function Highlighted({
  code,
  spec,
}: {
  code: string;
  spec?: LanguageSpec;
}) {
  if (!spec) return <>{code}</>;
  return (
    <>
      {highlight(code, spec).map((t, i) => (
        <span key={i} className={CLASS[t.type]}>
          {t.text}
        </span>
      ))}
    </>
  );
}
