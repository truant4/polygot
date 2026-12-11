/**
 * ODIN BACKEND  —  IR Module  ─▶  Odin source
 * =====================================================================
 * Odin is the gentlest of the three systems targets, and the interesting work
 * is therefore concentrated in two places rather than spread everywhere:
 *
 *  1. PARENTHESES, which are the real hazard here. Odin's binary precedence
 *     is Go's, not C's, and it differs in three ways that all change meaning
 *     silently:
 *
 *         C                              Odin
 *         a & b == c   →  a & (b == c)   (a & b) == c
 *         a | b + c    →  a | (b + c)    (a | b) + c
 *         a << 1 + 2   →  a << (1 + 2)   (a << 1) + 2
 *
 *     `|` and `~` sit at the ADDITIVE level and `&`, `<<`, `>>` at the
 *     MULTIPLICATIVE one, so a mixed expression regroups unless it is
 *     re-derived from ODIN_PRECEDENCE — which is exactly why the IR keeps a
 *     tree and the frontend throws C's parentheses away.
 *
 *  2. DECLARATION SYNTAX, which is backwards from C: `name: type = value`,
 *     `name :: proc(a: int) -> int`, and `main :: proc()`. The one free gift
 *     is that Odin zero-initializes, so `int n;` is just `n: int` with no
 *     invented `= 0`.
 *
 * Three smaller frictions, handled deliberately:
 *
 *  - Procedure parameters are IMMUTABLE. C reassigns them freely, so a
 *    parameter the body writes to is taken as `n_in` and shadowed by a local
 *    `n := n_in`, with a diagnostic, because the signature no longer matches.
 *  - Conditions must be `bool`: `if (n)` becomes `if n != 0`, and `!n` on an
 *    integer becomes `n == 0`.
 *  - There is no `while` keyword. `for cond { }` is the while loop, `for { }`
 *    is the infinite loop, and `for init; cond; post { }` takes a C for-loop
 *    verbatim — including the update, which `continue` therefore cannot skip.
 *
 * Integer division needs NO rewrite: Odin's `/` truncates toward zero on
 * integers and its `%` is the truncated remainder, both exactly like C.
 * (`%%` is the other modulo, and is deliberately not used here.)
 *
 * `fmt.printf` is the one place where the C heritage pays off: Odin's verbs
 * are C's, so the format string passes through almost untouched. Only `%c`
 * needs help, because it wants a rune and C's `char` arrived as a `u8`.
 */
import type { Backend, EmitResult } from "../core/pipeline";
import type { Expr, FunctionDecl, IRType, Module, Stmt } from "../core/ir";
import { T } from "../core/ir";
import { warning, type Diagnostic } from "../core/diagnostics";

const INDENT = "\t";

/* ------------------------------------------------------------------ types -- */

/** `null` means Unknown — there is nothing to write in the type slot. */
function odinType(t: IRType): string | null {
  switch (t.tag) {
    case "Int":
      return "int";
    case "Float":
      return "f32";
    case "Double":
      return "f64";
    case "Char":
      return "u8";
    case "Bool":
      return "bool";
    case "String":
      return "string";
    case "Void":
      return "";
    case "Array": {
      const el = odinType(t.element);
      return el === null ? null : `[]${el}`;
    }
    case "Unknown":
      return null;
  }
}

function zeroFor(t: IRType): string {
  switch (t.tag) {
    case "Float":
    case "Double":
      return "0.0";
    case "Bool":
      return "false";
    case "String":
      return '""';
    default:
      return "0";
  }
}

const isIntegral = (t: IRType): boolean => t.tag === "Int" || t.tag === "Char";
const isFloat = (t: IRType): boolean => t.tag === "Float" || t.tag === "Double";
const isNumeric = (t: IRType): boolean => isIntegral(t) || isFloat(t);

/* ------------------------------------------------------------ precedence -- */

/**
 * Odin's binding power, loosest first. Note the two shared levels: `|` and `~`
 * are additive, and `&`, `<<`, `>>` are multiplicative. C scatters these
 * across five levels of their own, all looser than arithmetic.
 */
const ODIN_PRECEDENCE: Record<string, number> = {
  "||": 1, "&&": 2,
  "==": 3, "!=": 3, "<": 3, "<=": 3, ">": 3, ">=": 3,
  "+": 4, "-": 4, "|": 4, "~": 4,
  "*": 5, "/": 5, "%": 5, "&": 5, "<<": 5, ">>": 5,
};

const TERNARY_PREC = 0;
const UNARY_PREC = 6;
const ATOM_PREC = 99;

const COMPARISONS = ["==", "!=", "<", "<=", ">", ">="];

/** C's `^` is spelled `~` in Odin, and `^` means "pointer to". */
const C_TO_ODIN_BINARY: Record<string, string> = { "^": "~" };
const C_TO_ODIN_ASSIGN: Record<string, string> = { "^=": "~=" };

/* --------------------------------------------------------------- keywords -- */

/**
 * Odin has no raw-identifier escape, so a C variable called `map` or `in`
 * cannot keep its name — it gets an underscore and a diagnostic.
 */
const ODIN_KEYWORDS = new Set([
  "align_of", "asm", "auto_cast", "bit_field", "bit_set", "break", "cast",
  "context", "continue", "defer", "distinct", "do", "dynamic", "else", "enum",
  "fallthrough", "for", "foreign", "if", "import", "in", "map", "matrix",
  "not_in", "offset_of", "or_break", "or_continue", "or_else", "or_return",
  "package", "proc", "return", "size_of", "struct", "switch", "transmute",
  "type_of", "typeid", "union", "using", "when", "where",
]);

const needsRename = (name: string): boolean => ODIN_KEYWORDS.has(name);
const ident = (name: string): string => (needsRename(name) ? `${name}_` : name);

/* -------------------------------------------------------- type inference -- */

type TypeEnv = Map<string, IRType>;

function collectTypes(stmts: Stmt[], env: TypeEnv): void {
  for (const s of stmts) {
    switch (s.tag) {
      case "VarDecl":
        env.set(s.name, s.type);
        break;
      case "If":
        collectTypes(s.then, env);
        if (s.otherwise) collectTypes(s.otherwise, env);
        break;
      case "While":
      case "DoWhile":
        collectTypes(s.body, env);
        break;
      case "ForRange":
        env.set(s.varName, T.Int);
        collectTypes(s.body, env);
        break;
      case "ForC":
        if (s.init) collectTypes([s.init], env);
        collectTypes(s.body, env);
        break;
      default:
        break;
    }
  }
}

function wider(a: IRType, b: IRType): IRType {
  const rank = (t: IRType) =>
    t.tag === "Double" ? 3 : t.tag === "Float" ? 2 : isIntegral(t) ? 1 : 0;
  return rank(a) >= rank(b) ? a : b;
}

function exprType(e: Expr, env: TypeEnv): IRType {
  switch (e.tag) {
    case "Literal":
      switch (e.kind) {
        case "int":
          return T.Int;
        case "float":
          return T.Double;
        case "string":
          return T.String;
        case "char":
          return T.Char;
        case "bool":
          return T.Bool;
      }
      return T.Unknown;
    case "Identifier":
      return env.get(e.name) ?? T.Unknown;
    case "Binary":
      if (COMPARISONS.includes(e.op) || e.op === "&&" || e.op === "||") return T.Bool;
      if (e.op === "<<" || e.op === ">>") return exprType(e.left, env);
      return wider(exprType(e.left, env), exprType(e.right, env));
    case "Unary":
      return e.op === "!" ? T.Bool : exprType(e.operand, env);
    case "Index": {
      const arr = exprType(e.array, env);
      return arr.tag === "Array" ? arr.element : T.Unknown;
    }
    case "Conditional": {
      const t = exprType(e.then, env);
      return t.tag === "Unknown" ? exprType(e.otherwise, env) : t;
    }
    case "Cast":
      return e.to;
    case "ArrayAlloc":
      return T.Array(e.element);
    case "Call":
      switch (e.callee) {
        case "strlen":
          return T.Int;
        case "sqrt":
        case "pow":
        case "fabs":
          return T.Double;
        case "abs":
          return T.Int;
        default:
          return T.Unknown;
      }
    case "RawExpr":
      return T.Unknown;
  }
}

/* ------------------------------------------------------ mutability pass -- */

function rootName(e: Expr): string | null {
  switch (e.tag) {
    case "Identifier":
      return e.name;
    case "Index":
      return rootName(e.array);
    default:
      return null;
  }
}

const SCANF_LIKE = new Set(["scanf", "fscanf", "sscanf"]);

/**
 * Odin locals are mutable either way, so this pass exists for one reason:
 * procedure parameters are NOT, and a parameter the body writes to has to be
 * renamed in the signature before the body is emitted.
 */
function collectMutations(stmts: Stmt[], out: Set<string>): void {
  const scanExpr = (e: Expr): void => {
    switch (e.tag) {
      case "Unary":
        if (e.op === "++" || e.op === "--") {
          const n = rootName(e.operand);
          if (n) out.add(n);
        }
        scanExpr(e.operand);
        break;
      case "Binary":
        scanExpr(e.left);
        scanExpr(e.right);
        break;
      case "Call":
        if (SCANF_LIKE.has(e.callee)) {
          for (const a of e.args.slice(1)) {
            const n = rootName(a);
            if (n) out.add(n);
          }
        }
        for (const a of e.args) scanExpr(a);
        break;
      case "Index":
        scanExpr(e.array);
        scanExpr(e.index);
        break;
      case "Conditional":
        scanExpr(e.cond);
        scanExpr(e.then);
        scanExpr(e.otherwise);
        break;
      case "Cast":
        scanExpr(e.expr);
        break;
      case "ArrayAlloc":
        if (e.size) scanExpr(e.size);
        break;
      default:
        break;
    }
  };

  for (const s of stmts) {
    switch (s.tag) {
      case "Assign": {
        const n = rootName(s.target);
        if (n) out.add(n);
        scanExpr(s.target);
        scanExpr(s.value);
        break;
      }
      case "VarDecl":
        if (s.init) scanExpr(s.init);
        break;
      case "ExprStmt":
        scanExpr(s.expr);
        break;
      case "If":
        scanExpr(s.cond);
        collectMutations(s.then, out);
        if (s.otherwise) collectMutations(s.otherwise, out);
        break;
      case "While":
      case "DoWhile":
        scanExpr(s.cond);
        collectMutations(s.body, out);
        break;
      case "ForRange":
        out.add(s.varName);
        scanExpr(s.start);
        scanExpr(s.end);
        collectMutations(s.body, out);
        break;
      case "ForC":
        if (s.init) collectMutations([s.init], out);
        if (s.cond) scanExpr(s.cond);
        if (s.update) collectMutations([s.update], out);
        collectMutations(s.body, out);
        break;
      case "Return":
        if (s.value) scanExpr(s.value);
        break;
      default:
        break;
    }
  }
}

/* ------------------------------------------------------------------ ctx -- */

interface Ctx {
  env: TypeEnv;
  mutated: Set<string>;
  diags: Diagnostic[];
  seen: Set<string>;
  /** Which `core:` packages the output has turned out to need. */
  imports: Set<string>;
  inEntry: boolean;
  returns: IRType;
}

function once(ctx: Ctx, key: string, message: string): void {
  if (ctx.seen.has(key)) return;
  ctx.seen.add(key);
  ctx.diags.push(warning(message));
}

function name(raw: string, ctx: Ctx): string {
  if (needsRename(raw)) {
    once(ctx, `kw:${raw}`, `Odin backend: '${raw}' is an Odin keyword and has no escape form, so it was renamed '${raw}_'.`);
  }
  return ident(raw);
}

/* ----------------------------------------------------------- expressions -- */

/**
 * How tight the LEFT operand has to be. Two reasons it is not simply the
 * operator's own precedence: comparisons do not chain, and Odin shares one
 * level between operators that mean very different things (`+` with `|`,
 * `*` with `&` and the shifts), where leaving the grouping implicit would be
 * unreadable even when it is correct.
 */
function leftMin(op: string, left: Expr): number {
  const prec = ODIN_PRECEDENCE[op] ?? ATOM_PREC;
  if (COMPARISONS.includes(op)) return prec + 1;
  if (left.tag === "Binary") {
    const mapped = C_TO_ODIN_BINARY[left.op] ?? left.op;
    if (ODIN_PRECEDENCE[mapped] === prec && mapped !== op) return prec + 1;
  }
  return prec;
}

function emitExpr(e: Expr, ctx: Ctx, min = 0): string {
  const wrap = (text: string, prec: number) => (prec < min ? `(${text})` : text);

  switch (e.tag) {
    case "Literal":
      switch (e.kind) {
        case "bool":
          return e.value;
        case "char":
          return e.value; // Odin's 'a' is a rune constant; it coerces to u8
        default:
          return e.value;
      }

    case "Identifier":
      if (e.name === "NULL") return "nil";
      return name(e.name, ctx);

    case "Binary": {
      if (e.op === "&&" || e.op === "||") {
        const prec = ODIN_PRECEDENCE[e.op];
        const text = `${boolExpr(e.left, ctx, prec)} ${e.op} ${boolExpr(e.right, ctx, prec + 1)}`;
        return wrap(text, prec);
      }

      const op = C_TO_ODIN_BINARY[e.op] ?? e.op;
      const prec = ODIN_PRECEDENCE[op] ?? ATOM_PREC;
      const want = op === "<<" || op === ">>" ? null : commonType(e.left, e.right, op, ctx);
      const left = want ? emitAs(e.left, want, ctx, leftMin(op, e.left)) : emitExpr(e.left, ctx, leftMin(op, e.left));
      const right = want ? emitAs(e.right, want, ctx, prec + 1) : emitExpr(e.right, ctx, prec + 1);
      return wrap(`${left} ${op} ${right}`, prec);
    }

    case "Unary": {
      if (!e.prefix || e.op === "++" || e.op === "--") {
        once(
          ctx,
          "incdec",
          `Odin backend: '${e.op}' used as a value has no Odin form — Odin has no increment operator; the operand is emitted without it.`,
        );
        return emitExpr(e.operand, ctx, min);
      }
      if (e.op === "!") {
        const t = exprType(e.operand, ctx.env);
        if (t.tag !== "Bool") {
          // Odin's `!` is bool-only; C meant "is zero".
          if (t.tag === "Unknown") {
            once(ctx, "not-unknown", "Odin backend: `!x` on a value of unknown type was read as C's `x == 0`.");
          }
          const prec = ODIN_PRECEDENCE["=="];
          return wrap(`${emitExpr(e.operand, ctx, prec + 1)} == 0`, prec);
        }
        return wrap(`!${emitExpr(e.operand, ctx, UNARY_PREC)}`, UNARY_PREC);
      }
      return wrap(`${e.op}${emitExpr(e.operand, ctx, UNARY_PREC)}`, UNARY_PREC);
    }

    case "Index":
      // Odin indexes with any integer type, so C's `int` needs no conversion.
      return `${emitExpr(e.array, ctx, ATOM_PREC)}[${emitExpr(e.index, ctx, 0)}]`;

    case "Conditional": {
      const want = commonType(e.then, e.otherwise, "?", ctx);
      return wrap(
        `${boolExpr(e.cond, ctx, TERNARY_PREC + 1)} ? ${emitAs(e.then, want, ctx, TERNARY_PREC + 1)} : ${emitAs(e.otherwise, want, ctx, TERNARY_PREC + 1)}`,
        TERNARY_PREC,
      );
    }

    case "ArrayAlloc": {
      const el = odinType(e.element) ?? "int";
      if (!e.size) return `[]${el}{}`;
      if (e.size.tag === "Literal" && e.size.kind === "int") {
        // Odin zero-initializes, so the elements need no spelling out.
        return `[${e.size.value}]${el}{}`;
      }
      return `make([]${el}, ${emitAs(e.size, T.Int, ctx, 0)})`;
    }

    case "Cast":
      return emitCast(e.to, e.expr, ctx, min);

    case "Call":
      return emitCallExpr(e, ctx);

    case "RawExpr":
      return e.text;
  }
}

/** Odin conversions are `type(value)`, which is already an atom. */
function emitCast(to: IRType, from: Expr, ctx: Ctx, min: number): string {
  const target = odinType(to);
  const source = exprType(from, ctx.env);

  if (target === null || to.tag === "Void" || to.tag === "Array") {
    once(ctx, "cast-dropped", "Odin backend: a pointer/unknown cast was dropped — it says nothing Odin can act on.");
    return emitExpr(from, ctx, min);
  }
  if (to.tag === "Bool") {
    // C's `(bool)x` is "x is non-zero"; Odin has no numeric→bool conversion.
    const prec = ODIN_PRECEDENCE["!="];
    const text = `${emitExpr(from, ctx, prec + 1)} != 0`;
    return prec < min ? `(${text})` : text;
  }
  if (source.tag === to.tag) return emitExpr(from, ctx, min);
  if (source.tag === "Bool") {
    // Odin will not convert a bool to a number; C's 0/1 has to be written out.
    once(
      ctx,
      "bool-to-int",
      "Odin backend: Odin has no bool→number conversion, so a boolean in an arithmetic position became an explicit `? 1 : 0`.",
    );
    return `(${emitExpr(from, ctx, TERNARY_PREC + 1)} ? 1 : 0)`;
  }
  // `int(f)` truncates toward zero, exactly like C's assignment did.
  return `${target}(${emitExpr(from, ctx, 0)})`;
}

/** Numeric literals are untyped constants in Odin and adapt to their context. */
const adaptive = (e: Expr): boolean =>
  e.tag === "Literal" && (e.kind === "int" || e.kind === "float");

function commonType(left: Expr, right: Expr, op: string, ctx: Ctx): IRType {
  const lt = exprType(left, ctx.env);
  const rt = exprType(right, ctx.env);

  let want: IRType;
  if (adaptive(left) && !adaptive(right)) want = rt;
  else if (adaptive(right) && !adaptive(left)) want = lt;
  else want = wider(lt, rt);

  if (["&", "|", "~", "<<", ">>"].includes(op) && !isIntegral(want)) return T.Int;
  if (want.tag === "Bool" && op !== "?") return T.Int;
  return want;
}

/**
 * Emit `e` where a `want` is required. Odin converts nothing numeric
 * implicitly between named types, so C's silent promotions have to be written
 * as conversions — only untyped constants get in for free.
 */
function emitAs(e: Expr, want: IRType, ctx: Ctx, min = 0): string {
  const t = exprType(e, ctx.env);

  if (want.tag === "Bool") return boolExpr(e, ctx, min);
  if (!isNumeric(want) || t.tag === "Unknown") return emitExpr(e, ctx, min);

  if (e.tag === "Literal" && e.kind === "int" && isFloat(want)) {
    return /[.eE]/.test(e.value) ? e.value : `${e.value}.0`;
  }
  if (adaptive(e) && isNumeric(t)) return emitExpr(e, ctx, min);
  if (t.tag === want.tag) return emitExpr(e, ctx, min);

  return emitCast(want, e, ctx, min);
}

/** A condition slot. C allows any scalar; Odin allows only `bool`. */
function boolExpr(e: Expr, ctx: Ctx, min = 0): string {
  const t = exprType(e, ctx.env);
  if (t.tag === "Bool") return emitExpr(e, ctx, min);
  if (isNumeric(t) || t.tag === "Unknown") {
    if (t.tag === "Unknown") {
      once(ctx, "cond-unknown", "Odin backend: a condition of unknown type was read as C's `!= 0`.");
    }
    const prec = ODIN_PRECEDENCE["!="];
    const text = `${emitExpr(e, ctx, prec + 1)} != 0`;
    return prec < min ? `(${text})` : text;
  }
  return emitExpr(e, ctx, min);
}

/* ------------------------------------------------------------ intrinsics -- */

/**
 * The type each `%` conversion needs its argument to have. Odin's verbs are
 * C's, so unlike the Rust and Zig backends this does not rewrite the format
 * string at all — it only reads it, to learn that `%c` wants a rune.
 */
function argumentTypes(fmt: string, ctx: Ctx): IRType[] {
  const inner = fmt.slice(1, -1);
  const wants: IRType[] = [];

  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === "\\") {
      i++;
      continue;
    }
    if (inner[i] !== "%") continue;
    if (inner[i + 1] === "%") {
      i++;
      continue;
    }
    let j = i + 1;
    while (j < inner.length && /[-+ 0#]/.test(inner[j])) j++;
    while (j < inner.length && /[0-9*]/.test(inner[j])) j++;
    if (inner[j] === ".") {
      j++;
      while (j < inner.length && /[0-9*]/.test(inner[j])) j++;
    }
    while (j < inner.length && /[hlLqjzt]/.test(inner[j])) j++;
    const conv = inner[j] ?? "";
    if (/[hlLqjzt]/.test(inner[i + 1] ?? "")) {
      once(ctx, "length-mod", "Odin backend: a printf length modifier (`%ld`, `%zu`) was left in place; Odin's verbs take the value's own type.");
    }
    wants.push(
      conv === "s" ? T.String :
      conv === "c" ? T.Char :
      /[fFgGeE]/.test(conv) ? T.Double :
      T.Int,
    );
    i = j;
  }
  return wants;
}

/** `%c` prints a character in Odin too, but it wants a rune, not a byte. */
function printfArg(e: Expr, want: IRType, ctx: Ctx): string {
  if (want.tag === "Char") return `rune(${emitExpr(e, ctx, 0)})`;
  return emitAs(e, want, ctx, 0);
}

function emitPrintf(fmtLiteral: string, argExprs: Expr[], ctx: Ctx): string {
  ctx.imports.add("core:fmt");
  const wants = argumentTypes(fmtLiteral, ctx);

  if (argExprs.length === 0 && wants.length === 0) {
    // No conversions at all: `fmt.println` is what an Odin programmer writes.
    const inner = fmtLiteral.slice(1, -1);
    if (inner.endsWith("\\n")) return `fmt.println("${inner.slice(0, -2)}")`;
    return `fmt.print("${inner}")`;
  }
  if (argExprs.length > wants.length) {
    once(ctx, "extra-args", "Odin backend: more printf arguments than conversions; the extras were left in the call for Odin to report.");
  }

  const args = argExprs.map((a, i) => printfArg(a, wants[i] ?? T.Int, ctx));
  // Odin's verbs ARE C's verbs, so the format string is passed through as-is.
  return `fmt.printf(${fmtLiteral}${args.length ? `, ${args.join(", ")}` : ""})`;
}

function emitCallStmt(e: Expr & { tag: "Call" }, ctx: Ctx): string[] {
  const fmt =
    e.args[0]?.tag === "Literal" && e.args[0].kind === "string" ? e.args[0].value : null;

  if (e.callee === "printf" && fmt) return [emitPrintf(fmt, e.args.slice(1), ctx)];

  if (SCANF_LIKE.has(e.callee) && e.args.length > 1) {
    // `core:fmt` has no scanf; reading a number means a reader from
    // `core:bufio` or `os.read` plus `strconv`, which the IR cannot choose.
    const targets = e.args
      .slice(1)
      .map((a) => rootName(a) ?? "?")
      .join(", ");
    ctx.diags.push(
      warning(`Odin backend: \`${e.callee}\` has no counterpart in core:fmt; reading ${targets} from stdin needs an os.read/bufio reader and strconv, so a TODO was emitted instead.`),
    );
    return [`// TODO: read ${targets} from stdin (os.read + strconv.parse_int).`];
  }

  return [emitCallExpr(e, ctx)];
}

function emitCallExpr(e: Expr & { tag: "Call" }, ctx: Ctx): string {
  const first = e.args[0];

  switch (e.callee) {
    case "puts":
      ctx.imports.add("core:fmt");
      return `fmt.println(${first ? emitExpr(first, ctx, 0) : '""'})`;

    case "printf":
      if (first?.tag === "Literal" && first.kind === "string") {
        return emitPrintf(first.value, e.args.slice(1), ctx);
      }
      // A non-literal format is fine here: Odin's printf takes a string value.
      ctx.imports.add("core:fmt");
      return `fmt.printf(${e.args.map((a) => emitExpr(a, ctx, 0)).join(", ")})`;

    case "strlen":
      return `len(${first ? emitExpr(first, ctx, 0) : '""'})`;

    case "abs":
    case "fabs":
      return `abs(${first ? emitExpr(first, ctx, 0) : "0"})`;

    case "sqrt":
      ctx.imports.add("core:math");
      return `math.sqrt(${first ? emitAs(first, T.Double, ctx, 0) : "0.0"})`;

    case "pow":
      ctx.imports.add("core:math");
      return `math.pow(${first ? emitAs(first, T.Double, ctx, 0) : "0.0"}, ${e.args[1] ? emitAs(e.args[1], T.Double, ctx, 0) : "0.0"})`;

    case "malloc":
    case "calloc":
      once(
        ctx,
        "alloc",
        `Odin backend: '${e.callee}' dropped — Odin allocates with \`make\`/\`new\` through the context allocator, and the IR has no pointer to allocate.`,
      );
      return "0";

    case "free":
      once(ctx, "alloc", "Odin backend: 'free' dropped — the matching allocation is not modeled in the IR.");
      return "0";

    default:
      return `${name(e.callee, ctx)}(${e.args.map((a) => emitExpr(a, ctx, 0)).join(", ")})`;
  }
}

/* ------------------------------------------------------------- statements -- */

function emitBlock(stmts: Stmt[], indent: string, out: string[], ctx: Ctx): void {
  for (const s of stmts) emitStmt(s, indent, out, ctx);
}

/** `name: type = value`, or just `name: type` — Odin zero-initializes. */
function declareVar(s: Stmt & { tag: "VarDecl" }, ctx: Ctx, out: string[], indent: string): void {
  const varName = name(s.name, ctx);

  if (s.type.tag === "Array") {
    const el = odinType(s.type.element) ?? "int";
    if (s.init?.tag === "ArrayAlloc" && s.init.size) {
      if (s.init.size.tag === "Literal" && s.init.size.kind === "int") {
        out.push(indent + `${varName}: [${s.init.size.value}]${el}`);
        return;
      }
      // A runtime length is a slice from the context allocator — and unlike
      // Zig, this needs no allocator argument and cannot fail.
      out.push(indent + `${varName} := make([]${el}, ${emitAs(s.init.size, T.Int, ctx, 0)})`);
      out.push(indent + `defer delete(${varName})`);
      return;
    }
    if (s.init && s.init.tag !== "ArrayAlloc") {
      once(
        ctx,
        "array-init",
        "Odin backend: C's brace initializer lists are not modeled in the IR, so only the first element survived.",
      );
      out.push(indent + `${varName} := []${el}{${emitExpr(s.init, ctx, 0)}}`);
      return;
    }
    out.push(indent + `${varName}: []${el}`);
    return;
  }

  const annotation = odinType(s.type);
  if (annotation === null || annotation === "") {
    // Unknown: `:=` is Odin's inferred declaration.
    if (s.init) {
      out.push(indent + `${varName} := ${emitExpr(s.init, ctx, 0)}`);
      return;
    }
    once(ctx, "unknown-decl", `Odin backend: '${s.name}' has an unknown type and no initializer; emitted \`int\`.`);
    out.push(indent + `${varName}: int`);
    return;
  }

  if (!s.init) {
    out.push(indent + `${varName}: ${annotation}`);
    return;
  }
  out.push(indent + `${varName}: ${annotation} = ${emitAs(s.init, s.type, ctx, 0)}`);
}

/** A ForC init or update, inline in the `for` header. */
function simpleClause(s: Stmt | undefined, ctx: Ctx): string | null {
  if (!s) return null;
  if (s.tag === "Assign") {
    const want = exprType(s.target, ctx.env);
    const op = C_TO_ODIN_ASSIGN[s.op] ?? s.op;
    return `${emitExpr(s.target, ctx, ATOM_PREC)} ${op} ${emitAs(s.value, want, ctx, 0)}`;
  }
  if (s.tag === "VarDecl" && s.type.tag !== "Array") {
    ctx.env.set(s.name, s.type);
    // `i := 0` rather than `i: int = 0`: the short form is what the three-clause
    // `for` is written with, and an untyped constant lands on `int` anyway.
    return `${name(s.name, ctx)} := ${s.init ? emitAs(s.init, s.type, ctx, 0) : zeroFor(s.type)}`;
  }
  if (s.tag === "ExprStmt") return emitExpr(s.expr, ctx, 0);
  return null;
}

function emitStmt(s: Stmt, indent: string, out: string[], ctx: Ctx): void {
  const inner = indent + INDENT;

  switch (s.tag) {
    case "VarDecl":
      ctx.env.set(s.name, s.type);
      declareVar(s, ctx, out, indent);
      break;

    case "Assign": {
      const want = exprType(s.target, ctx.env);
      const op = C_TO_ODIN_ASSIGN[s.op] ?? s.op;
      out.push(indent + `${emitExpr(s.target, ctx, ATOM_PREC)} ${op} ${emitAs(s.value, want, ctx, 0)}`);
      break;
    }

    case "ExprStmt":
      if (s.expr.tag === "Call") {
        for (const line of emitCallStmt(s.expr, ctx)) out.push(indent + line);
      } else {
        out.push(indent + emitExpr(s.expr, ctx, 0));
      }
      break;

    case "If": {
      out.push(indent + `if ${boolExpr(s.cond, ctx, 0)} {`);
      emitBlock(s.then, inner, out, ctx);
      let otherwise = s.otherwise;
      while (otherwise && otherwise.length === 1 && otherwise[0].tag === "If") {
        const chained = otherwise[0];
        out.push(indent + `} else if ${boolExpr(chained.cond, ctx, 0)} {`);
        emitBlock(chained.then, inner, out, ctx);
        otherwise = chained.otherwise;
      }
      if (otherwise && otherwise.length > 0) {
        out.push(indent + "} else {");
        emitBlock(otherwise, inner, out, ctx);
      }
      out.push(indent + "}");
      break;
    }

    case "While":
      // Odin has no `while`: a one-clause `for` IS the while loop.
      out.push(indent + `for ${boolExpr(s.cond, ctx, 0)} {`);
      emitBlock(s.body, inner, out, ctx);
      out.push(indent + "}");
      break;

    case "DoWhile":
      // No do-while either; `for { }` is the infinite loop and the condition
      // is kept as a trailing guard rather than dropped.
      out.push(indent + "for {");
      emitBlock(s.body, inner, out, ctx);
      out.push(inner + `if !(${boolExpr(s.cond, ctx, 0)}) {`);
      out.push(inner + INDENT + "break");
      out.push(inner + "}");
      out.push(indent + "}");
      break;

    case "ForRange": {
      ctx.env.set(s.varName, T.Int);
      const varName = name(s.varName, ctx);
      const step = s.step.tag === "Literal" ? Number(s.step.value) : 1;
      if (s.step.tag !== "Literal") {
        once(ctx, "for-step", "Odin backend: a non-constant loop step was treated as 1.");
      }

      if (step === 1) {
        // Odin's range form, which only counts up by one.
        const op = s.inclusive ? "..=" : "..<";
        const start = emitAs(s.start, T.Int, ctx, ATOM_PREC);
        const end = emitAs(s.end, T.Int, ctx, ATOM_PREC);
        out.push(indent + `for ${varName} in ${start}${op}${end} {`);
      } else {
        const cmp = step > 0 ? (s.inclusive ? "<=" : "<") : s.inclusive ? ">=" : ">";
        const delta = Math.abs(step) || 1;
        out.push(
          indent +
            `for ${varName} := ${emitAs(s.start, T.Int, ctx, 0)}; ${varName} ${cmp} ${emitAs(s.end, T.Int, ctx, ODIN_PRECEDENCE[cmp] + 1)}; ${varName} ${step > 0 ? "+=" : "-="} ${delta} {`,
        );
      }
      emitBlock(s.body, inner, out, ctx);
      out.push(indent + "}");
      break;
    }

    case "ForC": {
      // Odin's three-clause `for` is C's, update included — so `continue`
      // cannot skip it and nothing has to be desugared.
      const init = simpleClause(s.init, ctx);
      const update = simpleClause(s.update, ctx);
      const cond = s.cond ? boolExpr(s.cond, ctx, 0) : "";

      if (s.init && init === null) emitStmt(s.init, indent, out, ctx);
      if (s.update && update === null) {
        ctx.diags.push(
          warning("Odin backend: this for-loop's update is not an expression; it was moved to the end of the body, where `continue` would skip it."),
        );
      }

      if (init === null && update === null) {
        out.push(indent + (cond ? `for ${cond} {` : "for {"));
      } else {
        out.push(indent + `for ${init ?? ""}; ${cond}; ${update ?? ""} {`);
      }
      emitBlock(s.body, inner, out, ctx);
      if (s.update && update === null) emitStmt(s.update, inner, out, ctx);
      out.push(indent + "}");
      break;
    }

    case "Return":
      if (ctx.inEntry) {
        if (s.value) {
          once(ctx, "main-return", "Odin backend: `main`'s return value was dropped — `main :: proc()` returns nothing.");
        }
        out.push(indent + "return");
      } else {
        out.push(indent + (s.value ? `return ${emitAs(s.value, ctx.returns, ctx, 0)}` : "return"));
      }
      break;

    case "Break":
      out.push(indent + "break");
      break;

    case "Continue":
      out.push(indent + "continue");
      break;

    case "RawStmt":
      out.push(indent + `// TODO: ${s.text}`);
      break;

    default: {
      const unhandled: never = s;
      ctx.diags.push(warning(`Odin backend: unhandled IR statement ${JSON.stringify(unhandled)}`));
      break;
    }
  }
}

/* --------------------------------------------------------------- functions -- */

function emitFunction(fn: FunctionDecl, out: string[], base: Ctx): void {
  const env: TypeEnv = new Map(base.env);
  const mutated = new Set<string>();
  collectMutations(fn.body, mutated);

  const shadowed = fn.params.filter((p) => mutated.has(p.name));
  for (const p of fn.params) env.set(p.name, p.type);
  collectTypes(fn.body, env);

  const ctx: Ctx = {
    env,
    mutated,
    diags: base.diags,
    seen: base.seen,
    imports: base.imports,
    inEntry: fn.isEntry === true,
    returns: fn.returnType,
  };

  if (fn.isEntry) {
    out.push("main :: proc() {");
  } else {
    const params = fn.params.map((p) => {
      const t = odinType(p.type);
      if (t === null) {
        base.diags.push(warning(`Odin backend: parameter '${p.name}' of ${fn.name} has an unknown type; assumed \`int\`.`));
      }
      // An assigned parameter cannot keep its name: Odin parameters are
      // immutable values.
      const pname = shadowed.includes(p) ? `${p.name}_in` : p.name;
      return `${ident(pname)}: ${t || "int"}`;
    });
    const ret = fn.returnType.tag === "Void" ? "" : ` -> ${odinType(fn.returnType) || "int"}`;
    if (fn.returnType.tag === "Unknown") {
      base.diags.push(warning(`Odin backend: ${fn.name} has an unknown return type; assumed \`int\`.`));
    }
    out.push(`${name(fn.name, ctx)} :: proc(${params.join(", ")})${ret} {`);
  }

  for (const p of shadowed) {
    base.diags.push(
      warning(`Odin backend: ${fn.name} assigns to its parameter '${p.name}', which Odin forbids; it is taken as '${p.name}_in' and shadowed by a local.`),
    );
    out.push(INDENT + `${ident(p.name)} := ${ident(`${p.name}_in`)}`);
  }

  const body = [...fn.body];
  const last = body[body.length - 1];
  if (last?.tag === "Return" && (fn.isEntry || fn.returnType.tag === "Void")) body.pop();

  emitBlock(body, INDENT, out, ctx);
  out.push("}");
}

/* ------------------------------------------------------------------ export -- */

export const odinBackend: Backend = {
  id: "odin",
  emit(ir: Module): EmitResult {
    const diags: Diagnostic[] = [];
    const globalEnv: TypeEnv = new Map();
    const imports = new Set<string>();
    const seen = new Set<string>();

    for (const top of ir.body) {
      if (top.tag === "GlobalVar") globalEnv.set(top.name, top.type);
    }

    const base: Ctx = {
      env: globalEnv,
      mutated: new Set(),
      diags,
      seen,
      imports,
      inEntry: false,
      returns: T.Void,
    };

    const body: string[] = [];
    for (const top of ir.body) {
      if (top.tag !== "GlobalVar") continue;
      const annotation = odinType(top.type) || "int";
      const value = top.init ? emitAs(top.init, top.type, base, 0) : null;
      body.push(`${name(top.name, base)}: ${annotation}${value ? ` = ${value}` : ""}`);
    }
    if (body.length > 0) body.push("");

    const functions = ir.body.filter((t): t is FunctionDecl => t.tag === "FunctionDecl");
    functions.forEach((fn, i) => {
      emitFunction(fn, body, base);
      if (i < functions.length - 1) body.push("");
    });

    if (body.length === 0) return { code: "// (nothing to translate)\n", diagnostics: diags };

    // Every Odin file names its package; the imports follow it.
    const out = ["package main", ""];
    if (imports.size > 0) {
      out.push(...[...imports].sort().map((p) => `import "${p}"`), "");
    }
    out.push(...body);

    const code = out.join("\n").replace(/[ \t]+$/gm, "");
    return { code: code.trimEnd() + "\n", diagnostics: diags };
  },
};
