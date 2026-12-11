/**
 * ZIG BACKEND  —  IR Module  ─▶  Zig source
 * =====================================================================
 * Zig refuses more C habits than any other target here, and it refuses them
 * at compile time rather than quietly. Five of those refusals shape this file:
 *
 *  1. SIGNED INTEGER DIVISION IS NOT AN OPERATOR. `a / b` on two `i32`s does
 *     not compile in Zig — the language makes you say which rounding you meant.
 *     C truncates toward zero, so integral `/` becomes `@divTrunc(a, b)` and
 *     integral `%` becomes `@rem(a, b)`. `isIntegral` is what decides, exactly
 *     as the Python backend uses it to choose `//`. Float division keeps `/`.
 *
 *  2. CONDITIONS ARE `bool`. `while (n)` is a type error, so an integral
 *     condition becomes `n != 0`, and `!n` becomes `n == 0`.
 *
 *  3. PARAMETERS ARE IMMUTABLE. There is no `mut` to ask for: a Zig parameter
 *     cannot be assigned to at all. C reassigns parameters constantly, so a
 *     parameter the body writes to is renamed `n_in` and shadowed by a real
 *     `var n` on the first line. That is the standard Zig workaround and it is
 *     reported as a diagnostic, because the signature no longer matches C's.
 *
 *  4. `var` vs `const` IS CHECKED BOTH WAYS. A `var` that is never written to
 *     is a compile error ("never mutated"), not a lint. `collectMutations`
 *     runs over the whole function before anything is emitted so each
 *     declaration can be decided once and correctly.
 *
 *  5. INDICES ARE `usize` and CASTS ARE BUILTINS. `@intCast`, `@intFromFloat`
 *     and `@floatFromInt` each handle exactly one conversion, so the source
 *     type has to be known before the right one can be chosen — hence the
 *     small inference pass.
 *
 * ForRange deliberately becomes `while (i < n) : (i += 1)` rather than Zig's
 * `for (0..n) |i|`. The `for` form binds `usize`, and every counter the C
 * frontend hands over is an `i32` that the body goes on to use in arithmetic;
 * the `while` form is what a Zig programmer writes when the counter has a
 * type of its own. ForC, on the other hand, maps *perfectly*: Zig's continue
 * expression is a C for-loop update, `continue` included, so no desugaring is
 * needed and nothing can skip the update.
 *
 * `std.debug.print` writes to stderr where C's `printf` wrote to stdout. It is
 * still the right call — stdout in Zig means an allocator-free writer, a
 * buffer and error handling at every call site — so it is used and the
 * difference is reported once.
 */
import type { Backend, EmitResult } from "../core/pipeline";
import type { Expr, FunctionDecl, IRType, Module, Stmt } from "../core/ir";
import { T } from "../core/ir";
import { warning, type Diagnostic } from "../core/diagnostics";

const INDENT = "    ";

/* ------------------------------------------------------------------ types -- */

/** `null` means Unknown — nothing can be written in an annotation slot. */
function zigType(t: IRType): string | null {
  switch (t.tag) {
    case "Int":
      return "i32";
    case "Float":
      return "f32";
    case "Double":
      return "f64";
    case "Char":
      return "u8";
    case "Bool":
      return "bool";
    case "String":
      return "[]const u8";
    case "Void":
      return "void";
    case "Array": {
      const el = zigType(t.element);
      return el === null ? null : `[]${el}`;
    }
    case "Unknown":
      return null;
  }
}

/** Zig value for a C declaration with no initializer. */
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
 * Zig's binding power, loosest first. Two departures from C matter here:
 * `&`, `^` and `|` all share ONE level and sit tighter than the comparisons
 * (C orders them separately and looser), and `||` is not logical-or at all —
 * it concatenates arrays. Logical or is the keyword `or`.
 */
const ZIG_PRECEDENCE: Record<string, number> = {
  "or": 1, "and": 2,
  "==": 3, "!=": 3, "<": 3, "<=": 3, ">": 3, ">=": 3,
  "&": 4, "^": 4, "|": 4,
  "<<": 5, ">>": 5,
  "+": 6, "-": 6,
  "*": 7, "/": 7, "%": 7,
};

const UNARY_PREC = 8;
const ATOM_PREC = 99;

const COMPARISONS = ["==", "!=", "<", "<=", ">", ">="];
const BITWISE = ["&", "^", "|"];
const C_TO_ZIG_LOGICAL: Record<string, string> = { "&&": "and", "||": "or" };

/* --------------------------------------------------------------- keywords -- */

/** C may name a variable `var`, `error` or `defer`; Zig takes `@"var"`. */
const ZIG_KEYWORDS = new Set([
  "addrspace", "align", "allowzero", "and", "anyframe", "anytype", "asm",
  "async", "await", "break", "callconv", "catch", "comptime", "const",
  "continue", "defer", "else", "enum", "errdefer", "error", "export", "extern",
  "fn", "for", "if", "inline", "linksection", "noalias", "noinline",
  "nosuspend", "opaque", "or", "orelse", "packed", "pub", "resume", "return",
  "struct", "suspend", "switch", "test", "threadlocal", "try", "union",
  "unreachable", "usingnamespace", "var", "volatile", "while",
]);

const ident = (name: string): string =>
  ZIG_KEYWORDS.has(name) ? `@"${name}"` : name;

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
 * Every name this body writes to. Zig checks this in BOTH directions — a
 * `const` that is assigned to is an error and a `var` that is never assigned
 * to is also an error — so the answer has to be right before the declaration
 * is written.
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
        // The counter is driven by the loop's own continue expression.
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
  /** Names already bound in this function, so a reused loop counter can be
   *  given its own block instead of colliding — Zig has no shadowing. */
  declared: Set<string>;
  /** Parameters the body assigns to, which had to be renamed and shadowed. */
  shadowed: Set<string>;
  diags: Diagnostic[];
  seen: Set<string>;
  /** Set when anything needs `const std = @import("std")`. */
  needsStd: { value: boolean };
  inEntry: boolean;
  returns: IRType;
}

function once(ctx: Ctx, key: string, message: string): void {
  if (ctx.seen.has(key)) return;
  ctx.seen.add(key);
  ctx.diags.push(warning(message));
}

/* ----------------------------------------------------------- expressions -- */

function emitExpr(e: Expr, ctx: Ctx, min = 0): string {
  const wrap = (text: string, prec: number) => (prec < min ? `(${text})` : text);

  switch (e.tag) {
    case "Literal":
      switch (e.kind) {
        case "bool":
          return e.value;
        case "char":
          return e.value; // C's 'a' and Zig's 'a' are both a byte-sized int
        case "string":
          return e.value;
        default:
          return e.value;
      }

    case "Identifier":
      if (e.name === "NULL") return "null";
      return ident(e.name);

    case "Binary": {
      const logical = C_TO_ZIG_LOGICAL[e.op];
      if (logical) {
        const prec = ZIG_PRECEDENCE[logical];
        // `and` inside `or` is parenthesised on purpose: precedence alone is
        // correct, but Zig's convention is to make the grouping visible.
        const text = `${boolExpr(e.left, ctx, prec + 1)} ${logical} ${boolExpr(e.right, ctx, prec + 1)}`;
        return wrap(text, prec);
      }

      const want = e.op === "<<" || e.op === ">>" ? null : commonType(e.left, e.right, e.op, ctx);

      // Signed integer `/` and `%` are not operators in Zig at all.
      if ((e.op === "/" || e.op === "%") && want && isIntegral(want)) {
        const builtin = e.op === "/" ? "@divTrunc" : "@rem";
        return `${builtin}(${emitAs(e.left, want, ctx, 0)}, ${emitAs(e.right, want, ctx, 0)})`;
      }

      const prec = ZIG_PRECEDENCE[e.op] ?? ATOM_PREC;
      // Comparisons don't chain, and mixing `&`/`^`/`|` at one shared level is
      // only readable with parentheses, so both force the issue.
      const strict = COMPARISONS.includes(e.op) || BITWISE.includes(e.op);
      const leftMin = strict ? prec + 1 : prec;
      const left = want ? emitAs(e.left, want, ctx, leftMin) : emitExpr(e.left, ctx, leftMin);
      const right = want ? emitAs(e.right, want, ctx, prec + 1) : emitExpr(e.right, ctx, prec + 1);
      return wrap(`${left} ${e.op} ${right}`, prec);
    }

    case "Unary": {
      if (!e.prefix || e.op === "++" || e.op === "--") {
        once(
          ctx,
          "incdec",
          `Zig backend: '${e.op}' used as a value has no Zig form — Zig has no increment operator; the operand is emitted without it.`,
        );
        return emitExpr(e.operand, ctx, min);
      }
      if (e.op === "!") {
        const t = exprType(e.operand, ctx.env);
        if (t.tag !== "Bool") {
          // Zig's `!` is bool-only; C meant "is zero".
          if (t.tag === "Unknown") {
            once(ctx, "not-unknown", "Zig backend: `!x` on a value of unknown type was read as C's `x == 0`.");
          }
          const prec = ZIG_PRECEDENCE["=="];
          return wrap(`${emitExpr(e.operand, ctx, prec + 1)} == 0`, prec);
        }
        return wrap(`!${emitExpr(e.operand, ctx, UNARY_PREC)}`, UNARY_PREC);
      }
      if (e.op === "+") return emitExpr(e.operand, ctx, min); // no unary plus in Zig
      return wrap(`${e.op}${emitExpr(e.operand, ctx, UNARY_PREC)}`, UNARY_PREC);
    }

    case "Index":
      return `${emitExpr(e.array, ctx, ATOM_PREC)}[${indexExpr(e.index, ctx)}]`;

    case "Conditional":
      // Zig's `if` is an expression; it needs parentheses as an operand.
      return wrap(
        `if (${boolExpr(e.cond, ctx, 0)}) ${emitExpr(e.then, ctx, 0)} else ${emitExpr(e.otherwise, ctx, 0)}`,
        0,
      );

    case "ArrayAlloc": {
      const el = zigType(e.element) ?? "i32";
      if (e.size && e.size.tag === "Literal" && e.size.kind === "int") {
        return `[_]${el}{${zeroFor(e.element)}} ** ${e.size.value}`;
      }
      if (e.size) {
        // A runtime length needs an allocator, which an expression slot has
        // nowhere to put. The declaration form handles this properly.
        once(
          ctx,
          "alloc-expr",
          "Zig backend: a runtime-sized array outside a declaration needs an explicit allocator; emitted an empty slice.",
        );
      }
      return `&[_]${el}{}`;
    }

    case "Cast":
      return emitCast(e.to, e.expr, ctx, min);

    case "Call":
      return emitCallExpr(e, ctx);

    case "RawExpr":
      return e.text;
  }
}

/**
 * Zig has one builtin per conversion, so the SOURCE type decides which one.
 * `@as` pins the result type, because the builtins infer theirs from context
 * and an expression slot does not always supply one.
 */
function emitCast(to: IRType, from: Expr, ctx: Ctx, min: number): string {
  const target = zigType(to);
  const source = exprType(from, ctx.env);

  if (target === null || to.tag === "Void" || to.tag === "Array" || to.tag === "String") {
    once(ctx, "cast-dropped", "Zig backend: a pointer/unknown cast was dropped — it says nothing Zig can act on.");
    return emitExpr(from, ctx, min);
  }
  if (to.tag === "Bool") {
    // C's `(bool)x` is "x is non-zero"; Zig has no numeric→bool cast.
    const prec = ZIG_PRECEDENCE["!="];
    const text = `${emitExpr(from, ctx, prec + 1)} != 0`;
    return prec < min ? `(${text})` : text;
  }
  if (source.tag === to.tag) return emitExpr(from, ctx, min);

  const inner = emitExpr(from, ctx, 0);
  if (isIntegral(to) && isFloat(source)) return `@as(${target}, @intFromFloat(${inner}))`;
  if (isIntegral(to) && source.tag === "Bool") return `@as(${target}, @intFromBool(${inner}))`;
  if (isIntegral(to)) return `@as(${target}, @intCast(${inner}))`;
  if (isFloat(to) && isIntegral(source)) return `@as(${target}, @floatFromInt(${inner}))`;
  if (isFloat(to) && isFloat(source)) return `@as(${target}, @floatCast(${inner}))`;

  once(ctx, "cast-unknown-source", `Zig backend: a cast to ${target} from an unknown type was emitted as @intCast/@floatFromInt may not fit; check it.`);
  return isFloat(to) ? `@as(${target}, @floatFromInt(${inner}))` : `@as(${target}, @intCast(${inner}))`;
}

/** A numeric literal takes its type from context in Zig, as comptime_int/float. */
const adaptive = (e: Expr): boolean =>
  e.tag === "Literal" && (e.kind === "int" || e.kind === "float");

function commonType(left: Expr, right: Expr, op: string, ctx: Ctx): IRType {
  const lt = exprType(left, ctx.env);
  const rt = exprType(right, ctx.env);

  let want: IRType;
  if (adaptive(left) && !adaptive(right)) want = rt;
  else if (adaptive(right) && !adaptive(left)) want = lt;
  else want = wider(lt, rt);

  if (BITWISE.includes(op) && !isIntegral(want)) return T.Int;
  if (want.tag === "Bool") return T.Int;
  return want;
}

/**
 * Emit `e` where a `want` is required. Zig performs NO implicit numeric
 * conversion that could lose information, so every promotion C did for free
 * has to be spelled out with a builtin.
 */
function emitAs(e: Expr, want: IRType, ctx: Ctx, min = 0): string {
  const t = exprType(e, ctx.env);

  if (want.tag === "Bool") return boolExpr(e, ctx, min);
  if (!isNumeric(want) || t.tag === "Unknown") return emitExpr(e, ctx, min);

  // comptime literals coerce on their own, except that an integer literal is
  // not a float literal.
  if (e.tag === "Literal" && e.kind === "int" && isFloat(want)) {
    return /[.eE]/.test(e.value) ? e.value : `${e.value}.0`;
  }
  if (adaptive(e) && isNumeric(t)) return emitExpr(e, ctx, min);
  if (t.tag === want.tag) return emitExpr(e, ctx, min);

  return emitCast(want, e, ctx, min);
}

/** An index or a length: Zig wants `usize`, C handed over an `i32`. */
function indexExpr(e: Expr, ctx: Ctx): string {
  if (e.tag === "Literal" && e.kind === "int") return e.value; // comptime_int coerces
  return `@intCast(${emitExpr(e, ctx, 0)})`;
}

/** A condition slot. C allows any scalar; Zig allows only `bool`. */
function boolExpr(e: Expr, ctx: Ctx, min = 0): string {
  const t = exprType(e, ctx.env);
  if (t.tag === "Bool") return emitExpr(e, ctx, min);
  if (isNumeric(t) || t.tag === "Unknown") {
    if (t.tag === "Unknown") {
      once(ctx, "cond-unknown", "Zig backend: a condition of unknown type was read as C's `!= 0`.");
    }
    const prec = ZIG_PRECEDENCE["!="];
    const text = `${emitExpr(e, ctx, prec + 1)} != 0`;
    return prec < min ? `(${text})` : text;
  }
  return emitExpr(e, ctx, min);
}

/* ------------------------------------------------------------ intrinsics -- */

/**
 * Every print goes through `std.debug.print`, which writes to STDERR. C's
 * `printf` wrote to stdout. The alternative is a writer, a buffer and `try`
 * at every call site, which would reshape every function signature in the
 * output — so the call stands and the difference is stated once.
 */
function requireDebugPrint(ctx: Ctx): void {
  ctx.needsStd.value = true;
  once(
    ctx,
    "stderr",
    "Zig backend: `std.debug.print` writes to stderr; C's `printf` wrote to stdout. Writing to stdout in Zig needs an explicit writer and error handling at every call.",
  );
}

/** One C conversion → one Zig placeholder, plus the type the argument needs. */
function convertSpec(inner: string, start: number, ctx: Ctx): { text: string; want: IRType; next: number } {
  let j = start + 1;
  let flags = "";
  while (j < inner.length && /[-+ 0#]/.test(inner[j])) {
    flags += inner[j];
    j++;
  }
  let width = "";
  while (j < inner.length && /[0-9*]/.test(inner[j])) {
    width += inner[j];
    j++;
  }
  let precision = "";
  if (inner[j] === ".") {
    j++;
    while (j < inner.length && /[0-9*]/.test(inner[j])) {
      precision += inner[j];
      j++;
    }
  }
  while (j < inner.length && /[hlLqjzt]/.test(inner[j])) j++;
  const conv = inner[j] ?? "";

  if (width.includes("*") || precision.includes("*")) {
    once(ctx, "star-width", "Zig backend: a `*` width/precision taken from an argument was dropped.");
    width = width.replace(/\*/g, "");
    precision = precision.replace(/\*/g, "");
  }

  const specifier =
    conv === "s" ? "s" :
    conv === "c" ? "c" :
    conv === "x" ? "x" :
    conv === "X" ? "X" :
    conv === "o" ? "o" :
    conv === "e" || conv === "E" ? "e" :
    "d";

  const want: IRType =
    conv === "s" ? T.String :
    conv === "c" ? T.Char :
    /[fFgGeE]/.test(conv) ? T.Double :
    T.Int;

  let tail = "";
  if (flags.includes("0") && !flags.includes("-") && width) tail += "0>";
  else if (flags.includes("-")) tail += "<";
  tail += width;
  if (precision) tail += `.${precision}`;

  return { text: tail ? `{${specifier}:${tail}}` : `{${specifier}}`, want, next: j };
}

/**
 * `printf("%d items\n", n)` → `std.debug.print("{d} items\n", .{n})`.
 * The trailing newline STAYS: unlike Rust's `println!`, Zig's print adds
 * nothing of its own. The `.{}` tuple is required even when empty.
 */
function emitPrint(fmtLiteral: string, argExprs: Expr[], ctx: Ctx): string {
  requireDebugPrint(ctx);

  const inner = fmtLiteral.slice(1, -1);
  let body = "";
  let argIndex = 0;
  const args: string[] = [];

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "\\") {
      body += ch + (inner[i + 1] ?? "");
      i++;
      continue;
    }
    if (ch === "{" || ch === "}") {
      body += ch + ch; // Zig escapes braces the same way
      continue;
    }
    if (ch !== "%") {
      body += ch;
      continue;
    }
    if (inner[i + 1] === "%") {
      body += "%";
      i++;
      continue;
    }

    const { text, want, next } = convertSpec(inner, i, ctx);
    body += text;
    const arg = argExprs[argIndex];
    if (arg) args.push(emitAs(arg, want, ctx, 0));
    argIndex++;
    i = next;
  }

  for (let k = argIndex; k < argExprs.length; k++) {
    once(ctx, "extra-args", "Zig backend: more printf arguments than conversions; the extras were appended.");
    body += " {any}";
    args.push(emitExpr(argExprs[k], ctx, 0));
  }

  return `std.debug.print("${body}", .{${args.join(", ")}})`;
}

function emitCallStmt(e: Expr & { tag: "Call" }, ctx: Ctx): string[] {
  const fmt =
    e.args[0]?.tag === "Literal" && e.args[0].kind === "string" ? e.args[0].value : null;

  if (e.callee === "printf" && fmt) return [emitPrint(fmt, e.args.slice(1), ctx) + ";"];

  if (SCANF_LIKE.has(e.callee) && e.args.length > 1) {
    // Reading a number from stdin in Zig means a reader, a buffer, a
    // delimiter and `std.fmt.parseInt` — four decisions the IR cannot make.
    const targets = e.args
      .slice(1)
      .map((a) => rootName(a) ?? "?")
      .join(", ");
    ctx.diags.push(
      warning(`Zig backend: \`${e.callee}\` has no Zig equivalent; reading ${targets} from stdin needs a buffered reader and an explicit parse, so a TODO was emitted instead.`),
    );
    return [`// TODO: read ${targets} from stdin (std.io reader + std.fmt.parseInt).`];
  }

  return [emitCallExpr(e, ctx) + ";"];
}

function emitCallExpr(e: Expr & { tag: "Call" }, ctx: Ctx): string {
  const first = e.args[0];

  switch (e.callee) {
    case "puts":
      requireDebugPrint(ctx);
      if (first?.tag === "Literal" && first.kind === "string") {
        const text = first.value.slice(1, -1).replace(/\{/g, "{{").replace(/\}/g, "}}");
        return `std.debug.print("${text}\\n", .{})`;
      }
      return `std.debug.print("{s}\\n", .{${first ? emitExpr(first, ctx, 0) : '""'}})`;

    case "printf":
      if (first?.tag === "Literal" && first.kind === "string") {
        return emitPrint(first.value, e.args.slice(1), ctx);
      }
      once(ctx, "printf-dynamic", "Zig backend: `printf` with a non-literal format cannot be translated — Zig's format string must be comptime-known.");
      requireDebugPrint(ctx);
      return `std.debug.print("{any}", .{${e.args.map((a) => emitExpr(a, ctx, 0)).join(", ")}})`;

    case "strlen":
      return `${emitExpr(first ?? { tag: "RawExpr", text: '""' }, ctx, ATOM_PREC)}.len`;

    case "abs":
    case "fabs":
      return `@abs(${first ? emitExpr(first, ctx, 0) : "0"})`;

    case "sqrt":
      ctx.needsStd.value = true;
      return `std.math.sqrt(${first ? emitAs(first, T.Double, ctx, 0) : "0.0"})`;

    case "pow":
      ctx.needsStd.value = true;
      return `std.math.pow(f64, ${first ? emitAs(first, T.Double, ctx, 0) : "0.0"}, ${e.args[1] ? emitAs(e.args[1], T.Double, ctx, 0) : "0.0"})`;

    case "malloc":
    case "calloc":
    case "free":
      once(
        ctx,
        "alloc",
        `Zig backend: '${e.callee}' dropped — Zig allocation goes through an explicit allocator, and the IR has no pointer to allocate.`,
      );
      return "0";

    default:
      return `${ident(e.callee)}(${e.args.map((a) => emitExpr(a, ctx, 0)).join(", ")})`;
  }
}

/* ------------------------------------------------------------- statements -- */

function emitBlock(stmts: Stmt[], indent: string, out: string[], ctx: Ctx): void {
  for (const s of stmts) emitStmt(s, indent, out, ctx);
}

/** The declaration keyword Zig checks in both directions. */
const bindingFor = (name: string, ctx: Ctx): string =>
  ctx.mutated.has(name) ? "var" : "const";

function declareVar(s: Stmt & { tag: "VarDecl" }, ctx: Ctx, out: string[], indent: string): void {
  const kw = bindingFor(s.name, ctx);
  const name = ident(s.name);

  if (s.type.tag === "Array") {
    const el = zigType(s.type.element) ?? "i32";
    if (s.init?.tag === "ArrayAlloc" && s.init.size) {
      if (s.init.size.tag === "Literal" && s.init.size.kind === "int") {
        const n = s.init.size.value;
        out.push(indent + `${kw} ${name}: [${n}]${el} = [_]${el}{${zeroFor(s.type.element)}} ** ${n};`);
        return;
      }
      // Zig has no runtime-sized array: this needs a real allocator, so say
      // which one and free it the way a Zig programmer would.
      ctx.needsStd.value = true;
      once(
        ctx,
        "runtime-array",
        `Zig backend: '${s.name}' has a runtime length, which Zig cannot stack-allocate; it became a page_allocator slice with \`catch unreachable\` where C's array declaration could not fail.`,
      );
      out.push(
        indent +
          `var ${name}: []${el} = std.heap.page_allocator.alloc(${el}, ${indexExpr(s.init.size, ctx)}) catch unreachable;`,
      );
      out.push(indent + `defer std.heap.page_allocator.free(${name});`);
      out.push(indent + `@memset(${name}, ${zeroFor(s.type.element)});`);
      return;
    }
    if (s.init && s.init.tag !== "ArrayAlloc") {
      once(
        ctx,
        "array-init",
        "Zig backend: C's brace initializer lists are not modeled in the IR, so only the first element survived.",
      );
      out.push(indent + `${kw} ${name} = [_]${el}{${emitExpr(s.init, ctx, 0)}};`);
      return;
    }
    out.push(indent + `${kw} ${name} = [_]${el}{};`);
    return;
  }

  const annotation = zigType(s.type);
  if (annotation === null) {
    // The shape the brief asks for when the type is Unknown: let Zig infer.
    if (s.init) {
      out.push(indent + `${kw} ${name} = ${emitExpr(s.init, ctx, 0)};`);
      return;
    }
    once(ctx, "unknown-decl", `Zig backend: '${s.name}' has an unknown type and no initializer; emitted \`i32\`.`);
    out.push(indent + `${kw} ${name}: i32 = 0;`);
    return;
  }

  const value = s.init ? emitAs(s.init, s.type, ctx, 0) : zeroFor(s.type);
  out.push(indent + `${kw} ${name}: ${annotation} = ${value};`);
}

/** A ForC update, or a ForRange step, as Zig's continue expression. */
function continueExpr(s: Stmt | undefined, ctx: Ctx): string | null {
  if (!s) return null;
  if (s.tag === "Assign") {
    const want = exprType(s.target, ctx.env);
    return `${emitExpr(s.target, ctx, ATOM_PREC)} ${s.op} ${emitAs(s.value, want, ctx, 0)}`;
  }
  if (s.tag === "ExprStmt") return emitExpr(s.expr, ctx, 0);
  return null;
}

function emitStmt(s: Stmt, indent: string, out: string[], ctx: Ctx): void {
  const inner = indent + INDENT;

  switch (s.tag) {
    case "VarDecl":
      ctx.env.set(s.name, s.type);
      ctx.declared.add(s.name);
      declareVar(s, ctx, out, indent);
      break;

    case "Assign": {
      const want = exprType(s.target, ctx.env);
      const op = s.op;
      out.push(indent + `${emitExpr(s.target, ctx, ATOM_PREC)} ${op} ${emitAs(s.value, want, ctx, 0)};`);
      break;
    }

    case "ExprStmt":
      if (s.expr.tag === "Call") {
        for (const line of emitCallStmt(s.expr, ctx)) out.push(indent + line);
      } else {
        out.push(indent + emitExpr(s.expr, ctx, 0) + ";");
      }
      break;

    case "If": {
      out.push(indent + `if (${boolExpr(s.cond, ctx, 0)}) {`);
      emitBlock(s.then, inner, out, ctx);
      let otherwise = s.otherwise;
      while (otherwise && otherwise.length === 1 && otherwise[0].tag === "If") {
        const chained = otherwise[0];
        out.push(indent + `} else if (${boolExpr(chained.cond, ctx, 0)}) {`);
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
      out.push(indent + `while (${boolExpr(s.cond, ctx, 0)}) {`);
      emitBlock(s.body, inner, out, ctx);
      out.push(indent + "}");
      break;

    case "DoWhile":
      // Zig has no do-while; the condition is kept as a trailing guard.
      out.push(indent + "while (true) {");
      emitBlock(s.body, inner, out, ctx);
      out.push(inner + `if (!(${boolExpr(s.cond, ctx, 0)})) break;`);
      out.push(indent + "}");
      break;

    case "ForRange": {
      ctx.env.set(s.varName, T.Int);
      const name = ident(s.varName);
      const step = s.step.tag === "Literal" ? Number(s.step.value) : 1;
      if (s.step.tag !== "Literal") {
        once(ctx, "for-step", "Zig backend: a non-constant loop step was treated as 1.");
      }
      const up = step > 0;
      const cmp = up ? (s.inclusive ? "<=" : "<") : s.inclusive ? ">=" : ">";
      const delta = Math.abs(step) || 1;

      // Zig has no shadowing: a counter whose name is already taken in this
      // function gets a block of its own rather than a redeclaration error.
      const collides = ctx.declared.has(s.varName);
      const body = collides ? indent + INDENT : indent;
      if (collides) out.push(indent + "{");
      ctx.declared.add(s.varName);

      out.push(body + `var ${name}: i32 = ${emitAs(s.start, T.Int, ctx, 0)};`);
      out.push(
        body +
          `while (${name} ${cmp} ${emitAs(s.end, T.Int, ctx, ZIG_PRECEDENCE[cmp] + 1)}) : (${name} ${up ? "+=" : "-="} ${delta}) {`,
      );
      emitBlock(s.body, body + INDENT, out, ctx);
      out.push(body + "}");
      if (collides) out.push(indent + "}");
      break;
    }

    case "ForC": {
      // Zig's continue expression IS a C for-loop update — the only backend
      // here that needs no desugaring, and the only one where `continue`
      // cannot skip the update.
      const collides = s.init?.tag === "VarDecl" && ctx.declared.has(s.init.name);
      const body = collides ? indent + INDENT : indent;
      if (collides) out.push(indent + "{");

      if (s.init) emitStmt(s.init, body, out, ctx);
      const update = continueExpr(s.update, ctx);
      if (s.update && update === null) {
        ctx.diags.push(
          warning("Zig backend: this for-loop's update is not an expression; it was moved to the end of the body, where `continue` would skip it."),
        );
      }
      const cond = s.cond ? boolExpr(s.cond, ctx, 0) : "true";
      out.push(body + `while (${cond})${update ? ` : (${update})` : ""} {`);
      emitBlock(s.body, body + INDENT, out, ctx);
      if (s.update && update === null) emitStmt(s.update, body + INDENT, out, ctx);
      out.push(body + "}");
      if (collides) out.push(indent + "}");
      break;
    }

    case "Return":
      if (ctx.inEntry) {
        if (s.value) {
          once(ctx, "main-return", "Zig backend: `main`'s return value was dropped — `pub fn main() void` returns nothing.");
        }
        out.push(indent + "return;");
      } else {
        out.push(indent + (s.value ? `return ${emitAs(s.value, ctx.returns, ctx, 0)};` : "return;"));
      }
      break;

    case "Break":
      out.push(indent + "break;");
      break;

    case "Continue":
      out.push(indent + "continue;");
      break;

    case "RawStmt":
      out.push(indent + `// TODO: ${s.text}`);
      break;

    default: {
      const unhandled: never = s;
      ctx.diags.push(warning(`Zig backend: unhandled IR statement ${JSON.stringify(unhandled)}`));
      break;
    }
  }
}

/* --------------------------------------------------------------- functions -- */

function emitFunction(fn: FunctionDecl, out: string[], base: Ctx): void {
  const env: TypeEnv = new Map(base.env);
  const mutated = new Set<string>();
  collectMutations(fn.body, mutated);

  const shadowed = new Set<string>();
  for (const p of fn.params) {
    env.set(p.name, p.type);
    if (mutated.has(p.name)) shadowed.add(p.name);
  }
  collectTypes(fn.body, env);

  const ctx: Ctx = {
    env,
    mutated,
    declared: new Set(fn.params.map((p) => p.name)),
    shadowed,
    diags: base.diags,
    seen: base.seen,
    needsStd: base.needsStd,
    inEntry: fn.isEntry === true,
    returns: fn.returnType,
  };

  if (fn.isEntry) {
    out.push("pub fn main() void {");
  } else {
    const params = fn.params.map((p) => {
      const t = zigType(p.type);
      if (t === null) {
        base.diags.push(warning(`Zig backend: parameter '${p.name}' of ${fn.name} has an unknown type; assumed \`i32\`.`));
      }
      // A parameter the body writes to cannot keep its name: Zig parameters
      // are immutable and Zig has no shadowing.
      const name = shadowed.has(p.name) ? `${p.name}_in` : p.name;
      return `${ident(name)}: ${t ?? "i32"}`;
    });
    const ret = zigType(fn.returnType) ?? "i32";
    if (fn.returnType.tag === "Unknown") {
      base.diags.push(warning(`Zig backend: ${fn.name} has an unknown return type; assumed \`i32\`.`));
    }
    out.push(`fn ${ident(fn.name)}(${params.join(", ")}) ${ret} {`);
  }

  for (const p of fn.params) {
    if (!shadowed.has(p.name)) continue;
    base.diags.push(
      warning(`Zig backend: ${fn.name} assigns to its parameter '${p.name}', which Zig forbids; it is taken as '${p.name}_in' and shadowed by a local \`var\`.`),
    );
    out.push(INDENT + `var ${ident(p.name)}: ${zigType(p.type) ?? "i32"} = ${ident(`${p.name}_in`)};`);
  }

  const body = [...fn.body];
  const last = body[body.length - 1];
  // A trailing `return;` in a void function is noise in any language.
  if (last?.tag === "Return" && (fn.isEntry || fn.returnType.tag === "Void")) body.pop();

  emitBlock(body, INDENT, out, ctx);
  out.push("}");
}

/* ------------------------------------------------------------------ export -- */

export const zigBackend: Backend = {
  id: "zig",
  emit(ir: Module): EmitResult {
    const diags: Diagnostic[] = [];
    const globalEnv: TypeEnv = new Map();
    const needsStd = { value: false };
    const seen = new Set<string>();

    for (const top of ir.body) {
      if (top.tag === "GlobalVar") globalEnv.set(top.name, top.type);
    }

    const globalWrites = new Set<string>();
    for (const top of ir.body) {
      if (top.tag === "FunctionDecl") collectMutations(top.body, globalWrites);
    }

    const base: Ctx = {
      env: globalEnv,
      mutated: globalWrites,
      declared: new Set(),
      shadowed: new Set(),
      diags,
      seen,
      needsStd,
      inEntry: false,
      returns: T.Void,
    };

    // Globals first — file scope needs no allocator and no `unsafe`, so this
    // is one of the few places Zig is kinder than Rust.
    const body: string[] = [];
    for (const top of ir.body) {
      if (top.tag !== "GlobalVar") continue;
      const kw = globalWrites.has(top.name) ? "var" : "const";
      const annotation = zigType(top.type);
      const value = top.init ? emitAs(top.init, top.type, base, 0) : zeroFor(top.type);
      body.push(`${kw} ${ident(top.name)}: ${annotation ?? "i32"} = ${value};`);
    }
    if (body.length > 0) body.push("");

    const functions = ir.body.filter((t): t is FunctionDecl => t.tag === "FunctionDecl");
    functions.forEach((fn, i) => {
      emitFunction(fn, body, base);
      if (i < functions.length - 1) body.push("");
    });

    const out: string[] = [];
    if (needsStd.value) {
      out.push('const std = @import("std");', "");
    }
    out.push(...body);

    const code = out.join("\n").replace(/[ \t]+$/gm, "").replace(/\n+$/, "");
    return { code: (code.trim() ? code : "// (nothing to translate)") + "\n", diagnostics: diags };
  },
};
