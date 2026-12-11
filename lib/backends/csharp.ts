/**
 * C# BACKEND  —  IR Module  ─▶  C# source
 * =====================================================================
 * The Python example could let a function sit at top level. C# cannot: every
 * method must be a member of a type and the runtime wants one `Main`. So this
 * backend SYNTHESISES a container the IR has no node for — `class Program` —
 * and hangs each `FunctionDecl` off it as a `static` method, each `GlobalVar`
 * as a `static` field, and `isEntry` as `Main`. That class is deliberately a
 * local invention; a `Class` node in the IR would push C#'s object model onto
 * every other target that doesn't want it.
 *
 * Three things here are decisions, not transliteration:
 *
 *  1. Integer division is left ALONE. C# `/` on two ints truncates exactly as
 *     C does, so unlike Python there is no operator to swap. But it turns into
 *     a floating divide the moment either side is floating, which is why the
 *     type inference below still earns its keep.
 *
 *  2. C's implicit narrowing is NOT implicit in C#. `int n = 2.5;` compiles in
 *     C and is a hard error in C#; `float f = 1.5;` is an error too, because a
 *     bare `1.5` is a double. Every value that lands in a typed slot therefore
 *     goes through `coerce`, which compares the slot's type against the value's
 *     inferred type and writes down the cast, or the `f` suffix, that C only
 *     implied. Compound assignment gets expanded for the same reason: C's
 *     `n += 1.5` means `n = (int)(n + 1.5)`, and only the long form compiles.
 *
 *  3. Parentheses are re-derived from CSHARP_PRECEDENCE. That table agrees with
 *     C's for every operator the IR carries — C# kept `&` looser than `==`
 *     where Python did not — but it is written out and consulted rather than
 *     assumed, because "it's the same as C" is exactly the assumption that
 *     silently changes what `a & b == c` means.
 *
 * Method names are PascalCased so the output reads as C#; locals and params
 * keep their C spelling and pick up an `@` only when they collide with a C#
 * keyword, which is exact rather than a rename.
 */
import type { Backend, EmitResult } from "../core/pipeline";
import type { Expr, FunctionDecl, IRType, Module, Stmt } from "../core/ir";
import { warning, type Diagnostic } from "../core/diagnostics";

const INDENT = "    ";

/* ------------------------------------------------------------------ types -- */

function typeName(t: IRType): string {
  switch (t.tag) {
    case "Int":
      return "int";
    case "Float":
      return "float";
    case "Double":
      return "double";
    case "Char":
      return "char";
    case "Bool":
      return "bool";
    case "String":
      return "string";
    case "Void":
      return "void";
    case "Array":
      return `${typeName(t.element)}[]`;
    case "Unknown":
      return "object";
  }
}

const isIntegralType = (t: IRType): boolean => t.tag === "Int" || t.tag === "Char";
const isFloatingType = (t: IRType): boolean => t.tag === "Float" || t.tag === "Double";

/**
 * `int n;` in C holds whatever was in the slot. C# refuses to *read* an
 * unassigned local at all, so a declaration without an initializer gets the
 * type's zero value — the alternative is output that looks fine and will not
 * compile the moment the variable is used before its first assignment.
 */
function defaultFor(t: IRType): string {
  switch (t.tag) {
    case "Int":
      return "0";
    case "Float":
      return "0f";
    case "Double":
      return "0.0";
    case "Bool":
      return "false";
    case "Char":
      return "'\\0'";
    case "String":
      return '""';
    case "Array":
      return `new ${typeName(t.element)}[0]`;
    default:
      return "null";
  }
}

/** `1.` is not a C# literal; `1.0` is. Shared by the double and float forms. */
function normalizeFloat(value: string): string {
  return /\.$/.test(value) ? value + "0" : value;
}

/* --------------------------------------------------------------- identifiers -- */

const CS_KEYWORDS = new Set([
  "abstract", "as", "base", "bool", "break", "byte", "case", "catch", "char",
  "checked", "class", "const", "continue", "decimal", "default", "delegate",
  "do", "double", "else", "enum", "event", "explicit", "extern", "false",
  "finally", "fixed", "float", "for", "foreach", "goto", "if", "implicit",
  "in", "int", "interface", "internal", "is", "lock", "long", "namespace",
  "new", "null", "object", "operator", "out", "override", "params", "private",
  "protected", "public", "readonly", "ref", "return", "sbyte", "sealed",
  "short", "sizeof", "stackalloc", "static", "string", "struct", "switch",
  "this", "throw", "true", "try", "typeof", "uint", "ulong", "unchecked",
  "unsafe", "ushort", "using", "virtual", "void", "volatile", "while",
]);

/** C# has a verbatim-identifier escape, so a clashing name needs no rename. */
const ident = (name: string): string => (CS_KEYWORDS.has(name) ? `@${name}` : name);

/** `factorial` → `Factorial`, `count_up` → `CountUp`. Methods only. */
function pascal(name: string): string {
  const parts = name.split("_").filter((p) => p.length > 0);
  if (parts.length === 0) return name;
  return parts.map((p) => p[0].toUpperCase() + p.slice(1)).join("");
}

/* ------------------------------------------------------------ precedence -- */

/** C#'s binding power, loosest first. Written out, not inherited from C. */
const CSHARP_PRECEDENCE: Record<string, number> = {
  "||": 1,
  "&&": 2,
  "|": 3,
  "^": 4,
  "&": 5,
  "==": 6, "!=": 6,
  "<": 7, "<=": 7, ">": 7, ">=": 7,
  "<<": 8, ">>": 8,
  "+": 9, "-": 9,
  "*": 10, "/": 10, "%": 10,
};

const TERNARY_PREC = 0;
const UNARY_PREC = 11;
const POSTFIX_PREC = 12;
const ATOM_PREC = 99;

/* -------------------------------------------------------- type inference -- */

interface Ctx {
  env: Map<string, IRType>;
  diags: Diagnostic[];
  /** C name → C# method name, so call sites match the PascalCased methods. */
  methods: Map<string, string>;
  /** C name → declared return type, for coercing a call's result. */
  returns: Map<string, IRType>;
  /**
   * Names that already have a declaration in this method — params and
   * `VarDecl`s, but NOT a `ForRange` variable. C lets `for (i = 0; …)` drive a
   * variable declared further up, and C# would reject a second `int i` for it
   * (CS0136) as well as losing the value the C code expects to survive the
   * loop, so the `int` is only written when the name is new.
   */
  declared: Set<string>;
}

const UNKNOWN: IRType = { tag: "Unknown" };
const INT: IRType = { tag: "Int" };
const DOUBLE: IRType = { tag: "Double" };
const BOOL: IRType = { tag: "Bool" };

const rank = (t: IRType): number =>
  t.tag === "Double" ? 4 : t.tag === "Float" ? 3 : t.tag === "Int" ? 2 : t.tag === "Char" ? 1 : 0;

/** C's usual arithmetic conversions. Unknown poisons the result on purpose:
 *  claiming a type we cannot prove is how a wrong cast gets emitted. */
function wider(a: IRType, b: IRType): IRType {
  if (a.tag === "Unknown" || b.tag === "Unknown") return UNKNOWN;
  return rank(a) >= rank(b) ? a : b;
}

const COMPARISONS = new Set(["==", "!=", "<", "<=", ">", ">=", "&&", "||"]);

function inferType(e: Expr, ctx: Ctx): IRType {
  switch (e.tag) {
    case "Literal":
      switch (e.kind) {
        case "int":
          return INT;
        case "float":
          return DOUBLE; // an unsuffixed C# literal is a double, as in C
        case "char":
          return { tag: "Char" };
        case "bool":
          return BOOL;
        case "string":
          return { tag: "String" };
      }
    case "Identifier":
      return ctx.env.get(e.name) ?? UNKNOWN;
    case "Index": {
      const arr = inferType(e.array, ctx);
      return arr.tag === "Array" ? arr.element : UNKNOWN;
    }
    case "Binary":
      if (COMPARISONS.has(e.op)) return BOOL;
      return wider(inferType(e.left, ctx), inferType(e.right, ctx));
    case "Unary":
      return e.op === "!" ? BOOL : inferType(e.operand, ctx);
    case "Cast":
      return e.to;
    case "Conditional":
      return wider(inferType(e.then, ctx), inferType(e.otherwise, ctx));
    case "ArrayAlloc":
      return { tag: "Array", element: e.element };
    case "Call": {
      const declared = ctx.returns.get(e.callee);
      if (declared) return declared;
      switch (e.callee) {
        case "sqrt":
        case "pow":
        case "fabs":
          return DOUBLE;
        case "abs":
          return e.args[0] ? inferType(e.args[0], ctx) : INT;
        case "strlen":
          return INT;
        default:
          return UNKNOWN;
      }
    }
    case "RawExpr":
      return UNKNOWN;
  }
}

/**
 * Put `e` into a slot of type `target`. C performed these conversions
 * silently; C# demands they be written down, so this is where the difference
 * between the two languages' type rules actually gets paid for.
 */
function coerce(e: Expr, target: IRType, ctx: Ctx): string {
  const src = inferType(e, ctx);

  if (target.tag === "Bool" && src.tag !== "Bool") {
    // C's `bool b = n;` means "n is nonzero"; C# has no such conversion.
    return emitCond(e, ctx, 0);
  }
  if (isIntegralType(target) && src.tag === "Bool") {
    // The other direction: C's `!n` and `a < b` are ints, and C# will not put
    // a bool in an int slot, so the 1/0 C implies is spelled out.
    return `${emitExpr(e, ctx, TERNARY_PREC + 1)} ? 1 : 0`;
  }
  if (isIntegralType(target) && isFloatingType(src)) {
    // C truncates here implicitly; C# will not compile without the cast.
    return `(${typeName(target)})${emitExpr(e, ctx, UNARY_PREC)}`;
  }
  if (target.tag === "Float" && src.tag === "Double") {
    if (e.tag === "Literal" && e.kind === "float") return normalizeFloat(e.value) + "f";
    return `(float)${emitExpr(e, ctx, UNARY_PREC)}`;
  }
  if (target.tag === "Char" && src.tag === "Int" && e.tag !== "Literal") {
    return `(char)${emitExpr(e, ctx, UNARY_PREC)}`;
  }
  return emitExpr(e, ctx, 0);
}

/** What "false" is for a value of this type, in C's reading of it. */
function zeroFor(t: IRType): string {
  return t.tag === "Array" || t.tag === "String" ? "null" : "0";
}

/**
 * A value used as a truth value. C calls any nonzero scalar true; C# has no
 * conversion at all and `if (1)` simply does not compile, so the comparison C
 * left implicit is written out. Where the type is unknown the expression is
 * left alone — guessing `!= 0` about something that may already be a bool is
 * worse than letting the C# compiler say so.
 */
function emitCond(e: Expr, ctx: Ctx, min = 0): string {
  const t = inferType(e, ctx);
  if (t.tag === "Bool" || t.tag === "Unknown" || t.tag === "Void") return emitExpr(e, ctx, min);
  const prec = CSHARP_PRECEDENCE["!="];
  const text = `${emitExpr(e, ctx, prec)} != ${zeroFor(t)}`;
  return prec < min ? `(${text})` : text;
}

/* ------------------------------------------------------- emit expression -- */

/** `min` is the precedence the surrounding context requires; below it, parenthesise. */
function emitExpr(e: Expr, ctx: Ctx, min = 0): string {
  const wrap = (text: string, prec: number) => (prec < min ? `(${text})` : text);

  switch (e.tag) {
    case "Literal":
      if (e.kind === "bool") return e.value === "true" ? "true" : "false";
      if (e.kind === "float") return normalizeFloat(e.value);
      return e.value; // int, char and string literals are spelled as in C

    case "Identifier":
      return e.name === "NULL" ? "null" : ident(e.name);

    case "Binary": {
      // No operator rewriting: `/`, `%`, `&`, `&&` all mean in C# what they
      // meant in C. Only the grouping has to be re-established — and `&&`/`||`
      // take booleans in C# where C took anything nonzero.
      const prec = CSHARP_PRECEDENCE[e.op] ?? ATOM_PREC;
      const operand = e.op === "&&" || e.op === "||" ? emitCond : emitExpr;
      const text = `${operand(e.left, ctx, prec)} ${e.op} ${operand(e.right, ctx, prec + 1)}`;
      return wrap(text, prec);
    }

    case "Unary": {
      if (e.op === "++" || e.op === "--") {
        // C# keeps both forms as expressions with C's meaning.
        return e.prefix
          ? wrap(`${e.op}${emitExpr(e.operand, ctx, UNARY_PREC)}`, UNARY_PREC)
          : wrap(`${emitExpr(e.operand, ctx, POSTFIX_PREC)}${e.op}`, POSTFIX_PREC);
      }
      if (e.op === "!") {
        const t = inferType(e.operand, ctx);
        if (t.tag !== "Bool" && t.tag !== "Unknown") {
          // `!n` on a number is `n == 0`; C# will not negate an int.
          const prec = CSHARP_PRECEDENCE["=="];
          return wrap(`${emitExpr(e.operand, ctx, prec)} == ${zeroFor(t)}`, prec);
        }
      }
      const inner = emitExpr(e.operand, ctx, UNARY_PREC);
      // `- -x`: without the space the two signs lex as a decrement.
      const sep = (e.op === "-" || e.op === "+") && inner.startsWith(e.op) ? " " : "";
      return wrap(`${e.op}${sep}${inner}`, UNARY_PREC);
    }

    case "Index":
      return `${emitExpr(e.array, ctx, ATOM_PREC)}[${emitExpr(e.index, ctx, 0)}]`;

    case "Conditional":
      // Right-associative, and looser than every binary operator — as in C.
      return wrap(
        `${emitCond(e.cond, ctx, TERNARY_PREC + 1)} ? ${emitExpr(e.then, ctx, TERNARY_PREC)} : ${emitExpr(e.otherwise, ctx, TERNARY_PREC)}`,
        TERNARY_PREC,
      );

    case "ArrayAlloc":
      return e.size
        ? `new ${typeName(e.element)}[${emitExpr(e.size, ctx, 0)}]`
        : `new ${typeName(e.element)}[0]`;

    case "Cast": {
      if (e.to.tag === "Unknown") {
        // A pointer cast. Nothing in a managed target corresponds to it.
        ctx.diags.push(warning("C# backend: pointer cast dropped — C# has no equivalent in safe code."));
        return emitExpr(e.expr, ctx, min);
      }
      if (e.to.tag === "Bool") {
        // `(bool)x` in C asks whether x is nonzero, and that translates exactly.
        return wrap(`${emitExpr(e.expr, ctx, CSHARP_PRECEDENCE["!="] + 1)} != 0`, CSHARP_PRECEDENCE["!="]);
      }
      // C#'s cast to an integral type truncates toward zero, as C's does.
      return wrap(`(${typeName(e.to)})${emitExpr(e.expr, ctx, UNARY_PREC)}`, UNARY_PREC);
    }

    case "Call":
      return emitCallExpr(e, ctx);

    case "RawExpr":
      return e.text;
  }
}

/* -------------------------------------------------------------- intrinsics -- */

interface Format {
  /** The body with `{}` doubled, for use inside `$"…"`. */
  interpolated: string;
  /** The body as written, for when nothing was substituted. */
  literal: string;
  substituted: boolean;
  newline: boolean;
  /** Set when the whole format is one bare `{expr}` — then `WriteLine(expr)`. */
  onlyArg: string | null;
}

/**
 * `printf("%d items\n", n)` → `Console.WriteLine($"{n} items")`.
 *
 * C#'s interpolated strings carry format specifiers of their own, so `%.2f`
 * becomes `{x:F2}` and `%5d` becomes `{x,5}` instead of being thrown away.
 * A trailing `\n` picks `WriteLine` over `Write` rather than being printed,
 * which is what makes the output read like C# instead of like C.
 */
function parseFormat(fmt: string, args: string[], argExprs: Expr[], ctx: Ctx): Format {
  const inner = fmt.slice(1, -1);
  let interpolated = "";
  let literal = "";
  let argIndex = 0;
  let substituted = false;
  let onlyArg: string | null = null;
  let pieces = 0;

  const push = (text: string) => {
    interpolated += text;
    literal += text;
  };

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];

    if (ch === "\\") {
      // C and C# spell their escapes the same way; pass the pair through.
      push(ch + (inner[i + 1] ?? ""));
      i++;
      continue;
    }
    if (ch === "{" || ch === "}") {
      interpolated += ch + ch; // `{` is the hole marker inside `$"…"`
      literal += ch;
      continue;
    }
    if (ch !== "%") {
      push(ch);
      pieces++;
      continue;
    }
    if (inner[i + 1] === "%") {
      push("%");
      i++;
      continue;
    }

    let j = i + 1;
    let flags = "";
    while (j < inner.length && /[-+ 0#]/.test(inner[j])) flags += inner[j++];
    let width = "";
    while (j < inner.length && /[0-9]/.test(inner[j])) width += inner[j++];
    let precision = "";
    if (inner[j] === ".") {
      j++;
      while (j < inner.length && /[0-9]/.test(inner[j])) precision += inner[j++];
    }
    while (j < inner.length && /[hlLqjzt*]/.test(inner[j])) j++;
    const conv = inner[j] ?? "d";

    const arg = args[argIndex] ?? "";
    const argExpr = argExprs[argIndex];
    argIndex++;

    // A literal string argument belongs in the text, not in a hole: a nested
    // `"` inside `{…}` is a syntax error in C# before version 11.
    if (conv === "s" && !width && !precision && argExpr?.tag === "Literal" && argExpr.kind === "string") {
      const text = argExpr.value.slice(1, -1);
      interpolated += text.replace(/[{}]/g, (b) => b + b);
      literal += text;
      pieces++;
      i = j;
      continue;
    }

    let spec = "";
    if (width) spec += `,${flags.includes("-") ? "-" : ""}${width}`;
    if (/[feEgG]/.test(conv) && precision) spec += `:F${precision}`;
    else if (conv === "x") spec += ":x";
    else if (conv === "X") spec += ":X";
    else if (conv === "o") {
      ctx.diags.push(warning("C# backend: '%o' has no composite-format equivalent; printed in decimal."));
    }

    const hole = `{${arg}${spec}}`;
    interpolated += hole;
    literal += hole;
    substituted = true;
    onlyArg = spec === "" && pieces === 0 ? arg : null;
    pieces++;
    i = j;
  }

  let newline = false;
  if (interpolated.endsWith("\\n")) {
    newline = true;
    interpolated = interpolated.slice(0, -2);
    literal = literal.slice(0, -2);
    // `printf("%d\n", x)` is a WriteLine of x, not of a one-hole string.
  } else {
    onlyArg = null;
  }
  if (interpolated !== `{${onlyArg}}`) onlyArg = null;

  return { interpolated, literal, substituted, newline, onlyArg };
}

function printfLine(fmt: string, args: string[], argExprs: Expr[], ctx: Ctx): string {
  const f = parseFormat(fmt, args, argExprs, ctx);
  const call = f.newline ? "Console.WriteLine" : "Console.Write";
  if (f.onlyArg !== null) return `${call}(${f.onlyArg});`;
  if (!f.substituted) {
    if (f.literal === "" && f.newline) return "Console.WriteLine();";
    return `${call}("${f.literal}");`;
  }
  return `${call}($"${f.interpolated}");`;
}

/** The parse C# has instead of `scanf`: one `Console.ReadLine()` per value. */
function scanfLines(fmt: string, targets: Expr[], ctx: Ctx): string[] {
  const specs = fmt.slice(1, -1).match(/%[-+ 0#]*[0-9]*(?:\.[0-9]+)?[hlLqjzt]*([a-zA-Z])/g) ?? [];
  const reader = (spec: string | undefined, source: string): string => {
    const c = spec?.slice(-1) ?? "d";
    if (/[fgeEG]/.test(c)) return `double.Parse(${source})`;
    if (/[diuxXo]/.test(c)) return `int.Parse(${source})`;
    if (c === "c") return `${source}[0]`;
    return source;
  };

  const names = targets.map((t) => emitExpr(t, ctx, ATOM_PREC));

  if (names.length === 1) {
    return [`${names[0]} = ${reader(specs[0], "Console.ReadLine()")};`];
  }

  // C's scanf splits on whitespace regardless of line breaks; this reads one
  // line and splits it, which is the common case and not the general one.
  ctx.diags.push(
    warning("C# backend: multi-value scanf reads a single whitespace-separated line; C's scanf spans lines."),
  );
  const lines = ["var _fields = Console.ReadLine().Split(' ', StringSplitOptions.RemoveEmptyEntries);"];
  names.forEach((name, k) => {
    lines.push(`${name} = ${reader(specs[k], `_fields[${k}]`)};`);
  });
  return lines;
}

/** Calls that stand alone as a statement — they may need several lines. */
function emitCallStmt(e: Expr & { tag: "Call" }, ctx: Ctx): string[] {
  const fmt = e.args[0]?.tag === "Literal" && e.args[0].kind === "string" ? e.args[0].value : null;

  if (e.callee === "printf" && fmt) {
    return [printfLine(fmt, e.args.slice(1).map((a) => emitExpr(a, ctx, 0)), e.args.slice(1), ctx)];
  }
  if (e.callee === "scanf" && fmt && e.args.length > 1) {
    return scanfLines(fmt, e.args.slice(1), ctx);
  }
  if (e.callee === "malloc" || e.callee === "calloc" || e.callee === "free") {
    // Dropping these leaves no expression behind, and `null;` is not a
    // statement — so the call survives as a comment instead of as a hole.
    ctx.diags.push(warning(`C# backend: '${e.callee}' dropped — the CLR manages memory.`));
    return [`// ${e.callee}(${e.args.map((a) => emitExpr(a, ctx, 0)).join(", ")}) — the CLR manages memory`];
  }
  return [`${emitCallExpr(e, ctx)};`];
}

/** Calls used for their value. */
function emitCallExpr(e: Expr & { tag: "Call" }, ctx: Ctx): string {
  const args = e.args.map((a) => emitExpr(a, ctx, 0));

  switch (e.callee) {
    case "puts":
      return `Console.WriteLine(${args[0] ?? ""})`;
    case "printf": {
      const fmt = e.args[0]?.tag === "Literal" && e.args[0].kind === "string" ? e.args[0].value : null;
      if (fmt) return printfLine(fmt, args.slice(1), e.args.slice(1), ctx).replace(/;$/, "");
      // A runtime format string: C# composite formatting takes `{0}`, not `%d`.
      ctx.diags.push(warning("C# backend: printf with a non-literal format left as a Console.Write of its arguments."));
      return `Console.Write(${args.join(", ")})`;
    }
    case "strlen":
      return `${args[0] ?? ""}.Length`;
    case "abs":
    case "fabs":
      return `Math.Abs(${args[0] ?? ""})`;
    case "sqrt":
      return `Math.Sqrt(${args[0] ?? ""})`;
    case "pow":
      return `Math.Pow(${args[0] ?? ""}, ${args[1] ?? ""})`;
    case "malloc":
    case "calloc":
    case "free":
      // The frontend strips `*`, so the slot this lands in is a number, not a
      // reference: `0` at least compiles where `null` would not.
      ctx.diags.push(warning(`C# backend: '${e.callee}' dropped — the CLR manages memory.`));
      return "0";
    default: {
      const method = ctx.methods.get(e.callee);
      if (method) return `${method}(${args.join(", ")})`;
      ctx.diags.push(warning(`C# backend: '${e.callee}' has no mapping in the .NET library; emitted as-is.`));
      return `${e.callee}(${args.join(", ")})`;
    }
  }
}

/* ---------------------------------------------------------- emit statement -- */

interface FnCtx {
  isEntry: boolean;
  returnType: IRType;
}

function emitBraced(stmts: Stmt[], indent: string, out: string[], ctx: Ctx, fn: FnCtx): void {
  // A braced block is a C# scope, so names declared inside it leave with it —
  // which is what lets a later sibling loop declare `int i` again.
  const outer = ctx.declared;
  ctx.declared = new Set(outer);
  out.push(indent + "{");
  for (const s of stmts) emitStmt(s, indent + INDENT, out, ctx, fn);
  out.push(indent + "}");
  ctx.declared = outer;
}

/** A `for`-clause statement, which must be an expression and carry no `;`. */
function inlineStmt(s: Stmt | undefined, ctx: Ctx): string {
  if (!s) return "";
  switch (s.tag) {
    case "VarDecl":
      return `${typeName(s.type)} ${ident(s.name)} = ${s.init ? coerce(s.init, s.type, ctx) : defaultFor(s.type)}`;
    case "Assign":
      return assignText(s, ctx).replace(/;$/, "");
    case "ExprStmt":
      return emitExpr(s.expr, ctx, 0);
    default:
      ctx.diags.push(warning(`C# backend: '${s.tag}' cannot sit in a for-clause; the loop was left incomplete.`));
      return "";
  }
}

function assignText(s: Stmt & { tag: "Assign" }, ctx: Ctx): string {
  const target = emitExpr(s.target, ctx, ATOM_PREC);
  const slot = inferType(s.target, ctx);

  if (s.op === "=") return `${target} = ${coerce(s.value, slot, ctx)};`;

  // `n += 1.5` in C is `n = (int)(n + 1.5)`. C# rejects the short form when
  // the narrowing is not implicit, so expand it and truncate once, at the end.
  const binOp = s.op.slice(0, -1);
  if (isIntegralType(slot) && isFloatingType(inferType(s.value, ctx))) {
    const prec = CSHARP_PRECEDENCE[binOp] ?? ATOM_PREC;
    const sum = `${target} ${binOp} ${emitExpr(s.value, ctx, prec + 1)}`;
    return `${target} = (${typeName(slot)})(${sum});`;
  }
  return `${target} ${s.op} ${emitExpr(s.value, ctx, 0)};`;
}

function emitStmt(s: Stmt, indent: string, out: string[], ctx: Ctx, fn: FnCtx): void {
  switch (s.tag) {
    case "VarDecl":
      if (s.type.tag === "Unknown") {
        ctx.diags.push(warning(`C# backend: '${s.name}' has no known type; declared as 'object'.`));
      }
      out.push(indent + `${typeName(s.type)} ${ident(s.name)} = ${s.init ? coerce(s.init, s.type, ctx) : defaultFor(s.type)};`);
      ctx.declared.add(s.name);
      break;

    case "Assign":
      out.push(indent + assignText(s, ctx));
      break;

    case "ExprStmt":
      if (s.expr.tag === "Call") {
        for (const line of emitCallStmt(s.expr, ctx)) out.push(indent + line);
      } else {
        out.push(indent + emitExpr(s.expr, ctx, 0) + ";");
      }
      break;

    case "If": {
      out.push(indent + `if (${emitCond(s.cond, ctx, 0)})`);
      emitBraced(s.then, indent, out, ctx, fn);
      let otherwise = s.otherwise;
      // `else { if … }` is `else if`, for as long as the chain runs.
      while (otherwise && otherwise.length === 1 && otherwise[0].tag === "If") {
        const chained = otherwise[0];
        out.push(indent + `else if (${emitCond(chained.cond, ctx, 0)})`);
        emitBraced(chained.then, indent, out, ctx, fn);
        otherwise = chained.otherwise;
      }
      if (otherwise && otherwise.length > 0) {
        out.push(indent + "else");
        emitBraced(otherwise, indent, out, ctx, fn);
      }
      break;
    }

    case "While":
      out.push(indent + `while (${emitCond(s.cond, ctx, 0)})`);
      emitBraced(s.body, indent, out, ctx, fn);
      break;

    case "DoWhile":
      // C# has the real thing, so the condition stays where C put it.
      out.push(indent + "do");
      out.push(indent + "{");
      for (const st of s.body) emitStmt(st, indent + INDENT, out, ctx, fn);
      out.push(indent + `} while (${emitCond(s.cond, ctx, 0)});`);
      break;

    case "ForRange": {
      const step = s.step.tag === "Literal" ? Number(s.step.value) : 1;
      const v = ident(s.varName);
      const cmp = step > 0 ? (s.inclusive ? "<=" : "<") : s.inclusive ? ">=" : ">";
      const update =
        step === 1 ? `${v}++` : step === -1 ? `${v}--` : step > 0 ? `${v} += ${step}` : `${v} -= ${Math.abs(step)}`;
      // `for (i = 0; …)` over an already-declared `i` must NOT redeclare it:
      // C# forbids the shadowing outright, and C expects the value to outlive
      // the loop.
      const decl = ctx.declared.has(s.varName) ? "" : "int ";
      out.push(
        indent +
          `for (${decl}${v} = ${emitExpr(s.start, ctx, 0)}; ${v} ${cmp} ${emitExpr(s.end, ctx, CSHARP_PRECEDENCE["<"] + 1)}; ${update})`,
      );
      const outer = ctx.declared;
      ctx.declared = new Set(outer).add(s.varName);
      emitBraced(s.body, indent, out, ctx, fn);
      ctx.declared = outer;
      break;
    }

    case "ForC": {
      // C#'s `for` is C's, clause for clause — no desugaring needed.
      const init = inlineStmt(s.init, ctx);
      const update = inlineStmt(s.update, ctx);
      const cond = s.cond ? emitCond(s.cond, ctx, 0) : "";
      out.push(indent + `for (${init}; ${cond}; ${update})`);
      emitBraced(s.body, indent, out, ctx, fn);
      break;
    }

    case "Return":
      if (fn.isEntry) {
        // `Main` is void here, so a status has to be handed to the runtime
        // instead of returned. `Environment.Exit` ends the process exactly as
        // returning from C's main does.
        const status = s.value;
        if (!status || (status.tag === "Literal" && status.value === "0")) {
          out.push(indent + "return;");
        } else {
          out.push(indent + `Environment.Exit(${coerce(status, { tag: "Int" }, ctx)});`);
        }
      } else {
        out.push(indent + (s.value ? `return ${coerce(s.value, fn.returnType, ctx)};` : "return;"));
      }
      break;

    case "Break":
      out.push(indent + "break;");
      break;

    case "Continue":
      out.push(indent + "continue;");
      break;

    case "RawStmt":
      ctx.diags.push(warning(`C# backend: unmodeled statement left as a comment — "${s.text}"`));
      out.push(indent + `// TODO: ${s.text}`);
      break;
  }
}

/* ----------------------------------------------------------- emit function -- */

function collectTypes(stmts: Stmt[], env: Map<string, IRType>): void {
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
        env.set(s.varName, { tag: "Int" });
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

function emitMethod(fn: FunctionDecl, out: string[], ctx: Ctx, globals: Map<string, IRType>): void {
  const env = new Map(globals);
  for (const p of fn.params) env.set(p.name, p.type);
  collectTypes(fn.body, env);
  const local: Ctx = { ...ctx, env, declared: new Set([...ctx.declared, ...fn.params.map((p) => p.name)]) };

  const name = fn.isEntry ? "Main" : (ctx.methods.get(fn.name) ?? pascal(fn.name));
  const params = fn.params.map((p) => `${typeName(p.type)} ${ident(p.name)}`).join(", ");

  if (fn.isEntry) {
    if (fn.params.length > 0) {
      // argc/argv: C# hands the arguments over as a string[] instead.
      ctx.diags.push(warning("C# backend: main's parameters dropped — use `static void Main(string[] args)` if you need argv."));
    }
    out.push(INDENT + "static void Main()");
  } else {
    out.push(INDENT + `static ${typeName(fn.returnType)} ${name}(${params})`);
  }

  // A trailing `return 0;` in main is noise once Main is void.
  let body = fn.body;
  if (fn.isEntry) {
    const last = body[body.length - 1];
    if (last?.tag === "Return" && (!last.value || (last.value.tag === "Literal" && last.value.value === "0"))) {
      body = body.slice(0, -1);
    }
  }

  emitBraced(body, INDENT, out, local, { isEntry: !!fn.isEntry, returnType: fn.returnType });
}

/* ------------------------------------------------------------------ export -- */

export const csharpBackend: Backend = {
  id: "csharp",
  emit(ir: Module): EmitResult {
    const diags: Diagnostic[] = [];
    const globals = new Map<string, IRType>();
    const methods = new Map<string, string>();
    const returns = new Map<string, IRType>();

    for (const top of ir.body) {
      if (top.tag === "GlobalVar") {
        globals.set(top.name, top.type);
      } else {
        returns.set(top.name, top.returnType);
        const cs = top.isEntry ? "Main" : pascal(top.name);
        for (const [c, existing] of methods) {
          if (existing === cs) {
            diags.push(warning(`C# backend: '${top.name}' and '${c}' both PascalCase to '${cs}'.`));
          }
        }
        methods.set(top.name, cs);
      }
    }

    const ctx: Ctx = { env: globals, diags, methods, returns, declared: new Set(globals.keys()) };
    const members: string[][] = [];

    const fields: string[] = [];
    for (const top of ir.body) {
      if (top.tag !== "GlobalVar") continue;
      fields.push(
        INDENT + `static ${typeName(top.type)} ${ident(top.name)} = ${top.init ? coerce(top.init, top.type, ctx) : defaultFor(top.type)};`,
      );
    }
    if (fields.length > 0) members.push(fields);

    for (const top of ir.body) {
      if (top.tag !== "FunctionDecl") continue;
      const method: string[] = [];
      emitMethod(top, method, ctx, globals);
      members.push(method);
    }

    if (members.length === 0) {
      return { code: "// (nothing to translate)\n", diagnostics: diags };
    }

    const lines = [
      "using System;",
      "",
      "class Program",
      "{",
      ...members.flatMap((m, i) => (i === 0 ? m : ["", ...m])),
      "}",
    ];

    return { code: lines.join("\n").replace(/[ \t]+$/gm, "") + "\n", diagnostics: diags };
  },
};
