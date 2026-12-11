/**
 * Dead-simple syntax highlighter — "nothing crazy", on purpose.
 *
 * One left-to-right pass over the code, driven entirely by a LanguageSpec
 * (keywords, comment syntax, string delimiters). It colors keywords, strings,
 * numbers, comments and function-call names. No error checking, no scopes.
 *
 * ORDER MATTERS: comments and strings are matched FIRST, so a `//` inside a
 * string or the word `int` inside a comment isn't mis-colored. Identifiers are
 * matched last and only then checked against the keyword set.
 *
 * It returns tokens (not HTML) so the React side renders plain <span>s — no
 * dangerouslySetInnerHTML. Used for the read-only OUTPUT pane for now; the same
 * function will drive the editable input once the textarea overlay is added.
 */
import type { LanguageSpec } from "./core/languages";

export type TokenType =
  | "comment"
  | "string"
  | "number"
  | "keyword"
  | "fn"
  | "plain";

export interface Token {
  type: TokenType;
  text: string;
}

const isIdentStart = (c: string) => /[A-Za-z_]/.test(c);
const isIdentPart = (c: string) => /[A-Za-z0-9_]/.test(c);
const isDigit = (c: string) => /[0-9]/.test(c);

export function highlight(code: string, spec: LanguageSpec): Token[] {
  const tokens: Token[] = [];
  const keywords = new Set(spec.keywords);
  const [blockOpen, blockClose] = spec.blockComment ?? [];

  let plain = "";
  const flush = () => {
    if (plain) {
      tokens.push({ type: "plain", text: plain });
      plain = "";
    }
  };
  const push = (type: TokenType, text: string) => {
    flush();
    tokens.push({ type, text });
  };

  let i = 0;
  const n = code.length;
  while (i < n) {
    const rest = code.slice(i);

    // 1. block comment
    if (blockOpen && blockClose && rest.startsWith(blockOpen)) {
      const end = code.indexOf(blockClose, i + blockOpen.length);
      const stop = end === -1 ? n : end + blockClose.length;
      push("comment", code.slice(i, stop));
      i = stop;
      continue;
    }

    // 2. line comment
    if (spec.lineComment && rest.startsWith(spec.lineComment)) {
      const nl = code.indexOf("\n", i);
      const stop = nl === -1 ? n : nl;
      push("comment", code.slice(i, stop));
      i = stop;
      continue;
    }

    // 3. string literal
    const c = code[i];
    if (spec.stringDelims.includes(c)) {
      let j = i + 1;
      while (j < n) {
        if (code[j] === "\\") {
          j += 2;
          continue;
        }
        if (code[j] === c) {
          j++;
          break;
        }
        j++;
      }
      push("string", code.slice(i, j));
      i = j;
      continue;
    }

    // 4. number
    if (isDigit(c)) {
      let j = i;
      while (j < n && /[0-9._xXa-fA-F]/.test(code[j])) j++;
      push("number", code.slice(i, j));
      i = j;
      continue;
    }

    // 5. identifier → keyword, function, or plain
    if (isIdentStart(c)) {
      let j = i;
      while (j < n && isIdentPart(code[j])) j++;
      const word = code.slice(i, j);
      if (keywords.has(word)) {
        push("keyword", word);
      } else {
        // function call = identifier immediately followed by "(" (after spaces)
        let k = j;
        while (k < n && /\s/.test(code[k])) k++;
        push(code[k] === "(" ? "fn" : "plain", word);
      }
      i = j;
      continue;
    }

    // everything else accumulates as plain text
    plain += c;
    i++;
  }
  flush();
  return tokens;
}
