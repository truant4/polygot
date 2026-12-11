/*
 * C FRONTEND  —  C source  ─▶  IR Module
 * =====================================================================
 * Three passes, each small enough to read on its own:
 *
 *   1. clean    strip comments and preprocessor lines (string-aware, so a
 *               "//" inside a literal survives)
 *   2. tokenize flatten to a stream of {stmt | open | close} events, where
 *               every `{` is an `open` and every `}` a `close`
 *   3. build    fold that stream into nested IR statements; a `stmt` event
 *               immediately followed by `open` is a BLOCK HEADER
 *               (if / while / for / function), anything else is a statement
 *
 * Expressions get a real precedence parser rather than regex substitution.
 * That matters beyond tidiness: `a / b` can only be translated correctly if
 * the backend can see it IS a division and what its operand types are —
 * C truncates integer division, Python's `/` does not. Text replacement
 * cannot know that; a tree can.
 *
 * What the IR deliberately keeps: loop INTENT (`ForRange` vs `ForC`), call
 * NEUTRALITY (`printf` stays a Call — the f-string is the backend's job),
 * and `DoWhile`'s condition.
 */
import type { Frontend, ParseResult } from "../core/pipeline";
import type { Expr, IRType, Param, Stmt } from "../core/ir";
import { emptyModule, T } from "../core/ir";
import { warning, type Diagnostic } from "../core/diagnostics";

/* ----------------------------------------------------------- pre-cleaning -- */

/** Character scanner, not a regex: `"http://x"` must keep its slashes. */
function stripComments(src: string): string {
  let out = "";
  let i = 0;
  let inStr = false;
  let quote = "";

  while (i < src.length) {
    const c = src[i];
    if (inStr) {
      out += c;
      if (c === "\\") {
        out += src[i + 1] ?? "";
        i += 2;
        continue;
      }
      if (c === quote) inStr = false;
      i++;
      continue;
    }
    if (c === '"' || c === "'") {
      inStr = true;
      quote = c;
      out += c;
      i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

const stripPreprocessor = (s: string): string =>
  s
    .split("\n")
    .filter((l) => !l.trim().startsWith("#"))
    .join("\n");

/** Map a C type keyword to an IR type. Python ignores it; static targets won't. */
function cType(keyword: string): IRType {
  switch (keyword) {
    case "int":
    case "long":
    case "short":
    case "size_t":
      return T.Int;
    case "float":
      return T.Float;
    case "double":
      return T.Double;
    case "char":
      return T.Char;
    case "bool":
      return T.Bool;
    case "void":
      return T.Void;
    default:
      return T.Unknown;
  }
}

/** Words that can make up a type name, for spotting casts. */
const TYPE_WORDS = new Set([
  "int", "long", "short", "float", "double", "char", "bool",
  "void", "unsigned", "signed", "size_t",
]);

const TYPE_KW =
  "(?:const\\s+)?(?:unsigned\\s+|signed\\s+)?(?:static\\s+)?(?:int|long\\s+long|long|short|float|double|char|bool|size_t|void)";

/* ------------------------------------------------------- expression lexer -- */

interface Tok {
  kind: "id" | "num" | "str" | "char" | "op";
  text: string;
}

/** Longest-first, so `<<` wins over `<` and `+=` over `+`. */
const OPERATORS = [
  "<<=", ">>=",
  "++", "--", "&&", "||", "==", "!=", "<=", ">=", "<<", ">>",
  "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=",
  "+", "-", "*", "/", "%", "!", "~", "&", "|", "^", "<", ">",
  "(", ")", "[", "]", ",", "?", ":", ".", "=",
];

function lex(src: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;

  while (i < src.length) {
    const c = src[i];

    if (/\s/.test(c)) {
      i++;
      continue;
    }

    if (c === '"' || c === "'") {
      const quote = c;
      let text = c;
      i++;
      while (i < src.length) {
        text += src[i];
        if (src[i] === "\\") {
          text += src[i + 1] ?? "";
          i += 2;
          continue;
        }
        if (src[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      toks.push({ kind: quote === '"' ? "str" : "char", text });
      continue;
    }

    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
      let text = "";
      while (i < src.length && /[0-9a-fA-FxX.eE]/.test(src[i])) {
        // An `e`/`E` only continues the number as an exponent sign pair.
        if (/[eE]/.test(src[i]) && /[+-]/.test(src[i + 1] ?? "")) {
          text += src[i] + src[i + 1];
          i += 2;
          continue;
        }
        text += src[i];
        i++;
      }
      while (i < src.length && /[uUlLfF]/.test(src[i])) i++; // C suffixes
      toks.push({ kind: "num", text });
      continue;
    }

    if (/[A-Za-z_]/.test(c)) {
      let text = "";
      while (i < src.length && /[A-Za-z0-9_]/.test(src[i])) {
        text += src[i];
        i++;
      }
      toks.push({ kind: "id", text });
      continue;
    }

    const op = OPERATORS.find((o) => src.startsWith(o, i));
    if (op) {
      toks.push({ kind: "op", text: op });
      i += op.length;
      continue;
    }

    i++; // unknown character: skip rather than fail the whole parse
  }
  return toks;
}

/* ------------------------------------------------------ expression parser -- */

/** C binary precedence, loosest first. Mirrors the standard table. */
const BINARY_LEVELS: string[][] = [
  ["||"],
  ["&&"],
  ["|"],
  ["^"],
  ["&"],
  ["==", "!="],
  ["<", "<=", ">", ">="],
  ["<<", ">>"],
  ["+", "-"],
  ["*", "/", "%"],
];

class ExprParser {
  private pos = 0;
  private readonly toks: Tok[];

  constructor(toks: Tok[]) {
    this.toks = toks;
  }

  private peek(): Tok | undefined {
    return this.toks[this.pos];
  }

  private eat(text: string): boolean {
    const t = this.peek();
    if (t && t.kind === "op" && t.text === text) {
      this.pos++;
      return true;
    }
    return false;
  }

  parse(): Expr {
    return this.conditional();
  }

  get done(): boolean {
    return this.pos >= this.toks.length;
  }

  /** `cond ? a : b` — binds looser than every binary operator. */
  private conditional(): Expr {
    const cond = this.binary(0);
    if (!this.eat("?")) return cond;
    const then = this.conditional();
    this.eat(":");
    return { tag: "Conditional", cond, then, otherwise: this.conditional() };
  }

  private binary(level: number): Expr {
    if (level >= BINARY_LEVELS.length) return this.unary();

    let left = this.binary(level + 1);
    for (;;) {
      const t = this.peek();
      if (!t || t.kind !== "op" || !BINARY_LEVELS[level].includes(t.text)) break;
      this.pos++;
      left = { tag: "Binary", op: t.text, left, right: this.binary(level + 1) };
    }
    return left;
  }

  /**
   * `(int)x` — a cast, not a parenthesised expression. C's grammar puts this
   * at unary precedence, so it is checked before anything else here: without
   * it `(int)(a - b)` parses as the identifier `int` and the operand is lost.
   */
  private tryCast(): Expr | null {
    const open = this.peek();
    if (!open || open.kind !== "op" || open.text !== "(") return null;

    let j = this.pos + 1;
    const words: string[] = [];
    while (this.toks[j]?.kind === "id" && TYPE_WORDS.has(this.toks[j].text)) {
      words.push(this.toks[j].text);
      j++;
    }
    if (words.length === 0) return null;

    let pointer = false;
    while (this.toks[j]?.kind === "op" && this.toks[j].text === "*") {
      pointer = true;
      j++;
    }
    if (this.toks[j]?.kind !== "op" || this.toks[j].text !== ")") return null;

    this.pos = j + 1;
    // `(char *)p` says nothing a managed target can act on; keep the operand.
    const to = pointer ? T.Unknown : cType(words[words.length - 1]);
    return { tag: "Cast", to, expr: this.unary() };
  }

  private unary(): Expr {
    const cast = this.tryCast();
    if (cast) return cast;

    const t = this.peek();
    if (t && t.kind === "op" && ["!", "-", "+", "~", "++", "--", "*", "&"].includes(t.text)) {
      this.pos++;
      // `*p` and `&x` carry no meaning in a GC'd target; drop the operator and
      // keep the operand rather than emit something Python can't express.
      if (t.text === "*" || t.text === "&") return this.unary();
      return { tag: "Unary", op: t.text, operand: this.unary(), prefix: true };
    }
    return this.postfix();
  }

  private postfix(): Expr {
    let e = this.primary();
    for (;;) {
      if (this.eat("[")) {
        const index = this.conditional();
        this.eat("]");
        e = { tag: "Index", array: e, index };
        continue;
      }
      const t = this.peek();
      if (t && t.kind === "op" && (t.text === "++" || t.text === "--")) {
        this.pos++;
        e = { tag: "Unary", op: t.text, operand: e, prefix: false };
        continue;
      }
      break;
    }
    return e;
  }

  private primary(): Expr {
    const t = this.peek();
    if (!t) return { tag: "RawExpr", text: "" };

    if (this.eat("(")) {
      const inner = this.conditional();
      this.eat(")");
      return inner;
    }

    this.pos++;

    if (t.kind === "num") {
      const kind = /[.eE]/.test(t.text) ? "float" : "int";
      return { tag: "Literal", kind, value: t.text };
    }
    if (t.kind === "str") return { tag: "Literal", kind: "string", value: t.text };
    if (t.kind === "char") return { tag: "Literal", kind: "char", value: t.text };

    if (t.kind === "id") {
      if (t.text === "true" || t.text === "false") {
        return { tag: "Literal", kind: "bool", value: t.text };
      }
      if (t.text === "NULL") return { tag: "Identifier", name: "NULL" };

      // Call?
      const next = this.peek();
      if (next && next.kind === "op" && next.text === "(") {
        this.pos++;
        const args: Expr[] = [];
        if (!this.eat(")")) {
          for (;;) {
            args.push(this.conditional());
            if (this.eat(",")) continue;
            this.eat(")");
            break;
          }
        }
        return { tag: "Call", callee: t.text, args };
      }
      return { tag: "Identifier", name: t.text };
    }

    return { tag: "RawExpr", text: t.text };
  }
}

function parseExpr(text: string): Expr {
  const trimmed = text.trim();
  if (!trimmed) return { tag: "RawExpr", text: "" };
  const parser = new ExprParser(lex(trimmed));
  const e = parser.parse();
  return e;
}

/* ------------------------------------------------------- statement tokens -- */

type Event =
  | { type: "stmt"; text: string }
  | { type: "open" }
  | { type: "close" };

/** Split on `;` and braces, but never inside parentheses or string literals. */
function tokenizeStatements(src: string): Event[] {
  const events: Event[] = [];
  let buf = "";
  let paren = 0;
  let i = 0;

  const flush = () => {
    const t = buf.trim();
    if (t) events.push({ type: "stmt", text: t });
    buf = "";
  };

  while (i < src.length) {
    const c = src[i];

    if (c === '"' || c === "'") {
      const quote = c;
      buf += c;
      i++;
      while (i < src.length) {
        buf += src[i];
        if (src[i] === "\\") {
          buf += src[i + 1] ?? "";
          i += 2;
          continue;
        }
        if (src[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    if (c === "(") { paren++; buf += c; i++; continue; }
    if (c === ")") { paren = Math.max(0, paren - 1); buf += c; i++; continue; }

    if (c === "{" && paren === 0) {
      // `{` after `)`, `else`, `do` or nothing opens a block; otherwise it's
      // an initializer list and belongs to the statement text.
      const t = buf.trim();
      const isBlock = t === "" || /\)\s*$/.test(t) || /\belse\s*$/.test(t) || /\bdo\s*$/.test(t);
      if (isBlock) {
        flush();
        events.push({ type: "open" });
        i++;
        continue;
      }
      buf += c;
      i++;
      continue;
    }

    if (c === "}" && paren === 0) {
      flush();
      events.push({ type: "close" });
      i++;
      continue;
    }

    if (c === ";" && paren === 0) {
      flush();
      i++;
      continue;
    }

    buf += c;
    i++;
  }
  flush();
  return events;
}

/** Split on a separator at depth 0 — for `for(;;)` parts and argument lists. */
function splitTopLevel(str: string, sep: string): string[] {
  const out: string[] = [];
  let buf = "";
  let depth = 0;
  let inStr = false;
  let quote = "";

  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    if (inStr) {
      buf += c;
      if (c === "\\") { buf += str[i + 1] ?? ""; i++; continue; }
      if (c === quote) inStr = false;
      continue;
    }
    if (c === '"' || c === "'") { inStr = true; quote = c; buf += c; continue; }
    if (c === "(" || c === "[" || c === "{") { depth++; buf += c; continue; }
    if (c === ")" || c === "]" || c === "}") { depth--; buf += c; continue; }
    if (c === sep && depth === 0) { out.push(buf); buf = ""; continue; }
    buf += c;
  }
  out.push(buf);
  return out;
}

/** The text inside a header's outermost parentheses. */
function parenContent(text: string): string {
  const start = text.indexOf("(");
  if (start < 0) return "";
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")") {
      depth--;
      if (depth === 0) return text.slice(start + 1, i);
    }
  }
  return text.slice(start + 1);
}

/* --------------------------------------------------------- simple parsing -- */

const DECL_RE = new RegExp(`^${TYPE_KW}\\b([\\s\\S]*)$`);
const ASSIGN_OPS = ["=", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "<<=", ">>="];

/**
 * Split a declarator at its initializer: `a[3] = x * y` → `a[3]`, `x * y`.
 * Finds the first `=` at depth 0 that is not part of `==`, `<=`, `+=`, …
 */
function splitAtInit(text: string): { decl: string; init: string | null } {
  let depth = 0;
  let inStr = false;
  let quote = "";

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (c === "\\") { i++; continue; }
      if (c === quote) inStr = false;
      continue;
    }
    if (c === '"' || c === "'") { inStr = true; quote = c; continue; }
    if (c === "(" || c === "[" || c === "{") { depth++; continue; }
    if (c === ")" || c === "]" || c === "}") { depth--; continue; }
    if (depth !== 0) continue;

    if (c === "=" && text[i + 1] !== "=" && !/[=<>!+\-*/%&|^]/.test(text[i - 1] ?? "")) {
      return { decl: text.slice(0, i), init: text.slice(i + 1) };
    }
  }
  return { decl: text, init: null };
}

/** `int a[n] = …`, `int x = 5`, `int x` — possibly several per statement. */
function parseDeclarators(rest: string, type: IRType, diags: Diagnostic[]): Stmt[] {
  const out: Stmt[] = [];

  for (const raw of splitTopLevel(rest, ",")) {
    if (!raw.trim()) continue;

    // The initializer is split off FIRST, because the pointer stars that get
    // stripped below belong to the declarator alone. Stripping `*` across the
    // whole text — as the legacy transpiler did — silently eats multiplication:
    // `int r = (a + b) * c` became `r = a + b`, a wrong answer with no warning.
    const { decl, init } = splitAtInit(raw);
    const d = decl.replace(/\*/g, "").trim();
    const initText = init === null ? null : init.trim();
    if (!d) continue;

    // A braced initializer reaches the expression parser as `{1, 2, 3}`, which
    // it cannot represent — the IR has no array-literal node — so it yields the
    // first element and drops the rest. Until that node exists, say so loudly:
    // silently turning `{1, 2, 3}` into `1` is a wrong answer with no warning.
    if (initText?.startsWith("{")) {
      diags.push(
        warning(
          `C frontend: braced initializer for "${d}" is not supported yet; ` +
            `only its first element survives. Assign the elements individually.`,
        ),
      );
    }

    const arr = d.match(/^([A-Za-z_]\w*)\s*\[\s*([^\]]*)\s*\]$/);
    if (arr) {
      const [, name, sizeText] = arr;
      out.push({
        tag: "VarDecl",
        name,
        type: T.Array(type),
        init: initText
          ? parseExpr(initText)
          : { tag: "ArrayAlloc", element: type, size: sizeText.trim() ? parseExpr(sizeText) : undefined },
      });
      continue;
    }

    const bare = d.match(/^([A-Za-z_]\w*)$/);
    if (bare) {
      out.push({
        tag: "VarDecl",
        name: bare[1],
        type,
        init: initText ? parseExpr(initText) : undefined,
      });
      continue;
    }

    // A prototype (`int foo(int)`) or something unmodeled — keep the text.
    diags.push(warning(`C frontend: unhandled declarator "${d}"`));
    out.push({ tag: "RawStmt", text: raw.trim() });
  }
  return out;
}

/** Find an assignment operator at depth 0 (so `a[i+1] = x` and `==` are safe). */
function findAssign(s: string): { target: string; op: string; value: string } | null {
  let depth = 0;
  let inStr = false;
  let quote = "";

  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (c === "\\") { i++; continue; }
      if (c === quote) inStr = false;
      continue;
    }
    if (c === '"' || c === "'") { inStr = true; quote = c; continue; }
    if (c === "(" || c === "[") { depth++; continue; }
    if (c === ")" || c === "]") { depth--; continue; }
    if (depth !== 0) continue;

    for (const op of ASSIGN_OPS) {
      if (!s.startsWith(op, i)) continue;
      if (op === "=") {
        // Not ==, <=, >=, !=, nor the tail of += etc.
        if (s[i + 1] === "=") continue;
        if (/[=<>!+\-*/%&|^]/.test(s[i - 1] ?? "")) continue;
      }
      return { target: s.slice(0, i).trim(), op, value: s.slice(i + op.length).trim() };
    }
  }
  return null;
}

/** One `;`-free statement → one or more IR statements. */
function parseSimple(text: string, diags: Diagnostic[]): Stmt[] {
  const s = text.trim();
  if (!s) return [];

  if (s === "break") return [{ tag: "Break" }];
  if (s === "continue") return [{ tag: "Continue" }];

  if (/^return\b/.test(s)) {
    const value = s.replace(/^return\b/, "").trim();
    return [{ tag: "Return", value: value ? parseExpr(value) : undefined }];
  }

  // Declaration — must be tried before assignment (`int x = 5` is both).
  const decl = s.match(DECL_RE);
  if (decl && /^[A-Za-z_*\s]/.test(decl[1] ?? "")) {
    const kw = s.slice(0, s.length - (decl[1] ?? "").length).trim().split(/\s+/).pop() ?? "int";
    return parseDeclarators((decl[1] ?? "").trim(), cType(kw), diags);
  }

  // `i++` / `--n` as a whole statement → `i += 1`
  const incr = s.match(/^(\+\+|--)?\s*([A-Za-z_]\w*(?:\[[^\]]*\])?)\s*(\+\+|--)?$/);
  if (incr && (incr[1] || incr[3])) {
    const op = incr[1] ?? incr[3];
    return [{
      tag: "Assign",
      target: parseExpr(incr[2]),
      op: op === "++" ? "+=" : "-=",
      value: { tag: "Literal", kind: "int", value: "1" },
    }];
  }

  const asg = findAssign(s);
  if (asg) {
    return [{ tag: "Assign", target: parseExpr(asg.target), op: asg.op, value: parseExpr(asg.value) }];
  }

  return [{ tag: "ExprStmt", expr: parseExpr(s) }];
}

/* ------------------------------------------------------------- for-loops -- */

/** Constant step from `i++`, `i += 3`, `i = i - 2`, … or null if not constant. */
function constantStep(incr: string, v: string): number | null {
  const s = incr.trim();
  if (s === `${v}++` || s === `++${v}`) return 1;
  if (s === `${v}--` || s === `--${v}`) return -1;

  const patterns: Array<[RegExp, number]> = [
    [new RegExp(`^${v}\\s*\\+=\\s*(.+)$`), 1],
    [new RegExp(`^${v}\\s*-=\\s*(.+)$`), -1],
    [new RegExp(`^${v}\\s*=\\s*${v}\\s*\\+\\s*(.+)$`), 1],
    [new RegExp(`^${v}\\s*=\\s*${v}\\s*-\\s*(.+)$`), -1],
  ];
  for (const [re, sign] of patterns) {
    const m = s.match(re);
    if (!m) continue;
    const k = Number(m[1]);
    return Number.isNaN(k) ? null : sign * k;
  }
  return null;
}

/**
 * A counting loop becomes `ForRange` — intent a functional backend needs.
 * Anything else stays `ForC` rather than being quietly desugared here.
 */
function parseFor(inside: string, body: Stmt[], diags: Diagnostic[]): Stmt {
  const [initRaw = "", condRaw = "", incrRaw = ""] = splitTopLevel(inside, ";").map((p) => p.trim());

  const initMatch = initRaw.match(new RegExp(`^(?:${TYPE_KW}\\s+)?([A-Za-z_]\\w*)\\s*=\\s*(.+)$`));
  const condMatch = condRaw.match(/^([A-Za-z_]\w*)\s*(<=|<|>=|>)\s*(.+)$/);

  if (initMatch && condMatch && initMatch[1] === condMatch[1]) {
    const varName = initMatch[1];
    const step = constantStep(incrRaw, varName);
    const op = condMatch[2];
    const ascending = op === "<" || op === "<=";

    if (step !== null && step !== 0 && ascending === step > 0) {
      return {
        tag: "ForRange",
        varName,
        start: parseExpr(initMatch[2]),
        end: parseExpr(condMatch[3]),
        step: { tag: "Literal", kind: "int", value: String(step) },
        inclusive: op === "<=" || op === ">=",
        body,
      };
    }
  }

  const initStmts = initRaw ? parseSimple(initRaw, diags) : [];
  const updateStmts = incrRaw ? parseSimple(incrRaw, diags) : [];
  return {
    tag: "ForC",
    init: initStmts[0],
    cond: condRaw ? parseExpr(condRaw) : undefined,
    update: updateStmts[0],
    body,
  };
}

/* ------------------------------------------------------------ block build -- */

interface Built {
  stmts: Stmt[];
  next: number;
}

/** True when `events[i]` is a header: a statement whose next event opens a block. */
const opensBlock = (events: Event[], i: number): boolean =>
  events[i + 1]?.type === "open";

function buildBlock(events: Event[], start: number, diags: Diagnostic[]): Built {
  const stmts: Stmt[] = [];
  let i = start;

  while (i < events.length) {
    const ev = events[i];

    if (ev.type === "close") return { stmts, next: i + 1 };

    if (ev.type === "open") {
      // A bare `{ … }` block: inline its contents, C scoping has no Python form.
      const inner = buildBlock(events, i + 1, diags);
      stmts.push(...inner.stmts);
      i = inner.next;
      continue;
    }

    if (!opensBlock(events, i)) {
      stmts.push(...parseSimple(ev.text, diags));
      i++;
      continue;
    }

    // ---- block header ----------------------------------------------------
    const header = ev.text;
    const inner = buildBlock(events, i + 2, diags); // skip the `open`
    i = inner.next;

    if (/^else\s+if\b/.test(header)) {
      attachElse(stmts, [{ tag: "If", cond: parseExpr(parenContent(header)), then: inner.stmts }], diags);
      continue;
    }
    if (/^else\b/.test(header)) {
      attachElse(stmts, inner.stmts, diags);
      continue;
    }
    if (/^if\b/.test(header)) {
      stmts.push({ tag: "If", cond: parseExpr(parenContent(header)), then: inner.stmts });
      continue;
    }
    if (/^while\b/.test(header)) {
      stmts.push({ tag: "While", cond: parseExpr(parenContent(header)), body: inner.stmts });
      continue;
    }
    if (/^for\b/.test(header)) {
      stmts.push(parseFor(parenContent(header), inner.stmts, diags));
      continue;
    }
    if (/^do\b/.test(header)) {
      // The matching `while (cond)` is the NEXT stmt event; consume it so the
      // condition is kept rather than dropped.
      const after = events[i];
      let cond: Expr = { tag: "Literal", kind: "bool", value: "true" };
      if (after?.type === "stmt" && /^while\b/.test(after.text)) {
        cond = parseExpr(parenContent(after.text));
        i++;
      } else {
        diags.push(warning("C frontend: do-while without a trailing while condition."));
      }
      stmts.push({ tag: "DoWhile", body: inner.stmts, cond });
      continue;
    }

    diags.push(warning(`C frontend: unhandled block header "${header}"`));
    stmts.push({ tag: "RawStmt", text: header });
    stmts.push(...inner.stmts);
  }

  return { stmts, next: i };
}

/** Hang an `else` on the nearest preceding `If` that hasn't got one. */
function attachElse(stmts: Stmt[], otherwise: Stmt[], diags: Diagnostic[]): void {
  for (let i = stmts.length - 1; i >= 0; i--) {
    const s = stmts[i];
    if (s.tag !== "If") break;
    let target = s;
    while (target.otherwise?.length === 1 && target.otherwise[0].tag === "If") {
      target = target.otherwise[0];
    }
    if (!target.otherwise) {
      target.otherwise = otherwise;
      return;
    }
    break;
  }
  diags.push(warning("C frontend: `else` with no matching `if`."));
  stmts.push(...otherwise);
}

/* ---------------------------------------------------------- function parse -- */

const FUNC_HEADER = new RegExp(`^${TYPE_KW}[\\s\\*]+([A-Za-z_]\\w*)\\s*\\(([^()]*)\\)$`);

function parseParams(text: string): Param[] {
  return splitTopLevel(text, ",")
    .map((p) => p.replace(/\*/g, " ").trim())
    .filter((p) => p && p !== "void")
    .map((p) => {
      const parts = p.replace(/\[\s*\]/g, "").trim().split(/\s+/);
      const name = parts[parts.length - 1];
      const kw = parts.length > 1 ? parts[parts.length - 2] : "int";
      return { name, type: cType(kw) };
    });
}

/* ------------------------------------------------------------------ export -- */

export const cFrontend: Frontend = {
  id: "c",
  parse(src: string): ParseResult {
    const diags: Diagnostic[] = [];
    const mod = emptyModule();
    const clean = stripPreprocessor(stripComments(src)).trim();
    const events = tokenizeStatements(clean);

    let i = 0;
    while (i < events.length) {
      const ev = events[i];

      if (ev.type !== "stmt") {
        i++;
        continue;
      }

      if (opensBlock(events, i)) {
        const header = ev.text;
        const inner = buildBlock(events, i + 2, diags);
        i = inner.next;

        const fn = header.match(FUNC_HEADER);
        if (fn) {
          const retKw = header.trim().split(/\s+/)[0];
          mod.body.push({
            tag: "FunctionDecl",
            name: fn[1],
            params: parseParams(fn[2]),
            returnType: cType(retKw),
            isEntry: fn[1] === "main", // backends flatten main to top level
            body: inner.stmts,
          });
          continue;
        }

        // A block at top level that isn't a function (struct, extern "C", …).
        diags.push(warning(`C frontend: unhandled top-level block "${header}"`));
        continue;
      }

      // A global, or a prototype.
      for (const st of parseSimple(ev.text, diags)) {
        if (st.tag === "VarDecl") {
          mod.body.push({ tag: "GlobalVar", name: st.name, type: st.type, init: st.init });
        }
      }
      i++;
    }

    return { ir: mod, diagnostics: diags };
  },
};
