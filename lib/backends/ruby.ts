/**
 * RUBY BACKEND  —  IR Module  ─▶  Ruby source
 * =====================================================================
 * Ruby is the target where most of the IR lines up by itself, which makes the
 * few places it does NOT the whole content of this file.
 *
 * What lines up, and is therefore not commented on below: arrays are 0-based,
 * `!=`, `&&`, `||`, `!`, `^` (xor), the shifts and every compound assignment
 * mean what they mean in C; `?:` is a real ternary; `(int)x` is `x.to_i`,
 * which truncates toward zero exactly as C's cast does. `ForRange.inclusive`
 * maps straight onto `(a..b)` versus `(a...b)` — a rare case of the IR having
 * a distinction the target already draws, so it is passed through rather than
 * computed around.
 *
 * What does NOT line up:
 *
 *  1. A top-level local is NOT visible inside a `def`. C's globals therefore
 *     become `$globals`, and a reference is decorated at emission — but only
 *     when no parameter or local of the enclosing function shadows the name,
 *     because in C the inner declaration wins. `Ctx.globalNames` is that set,
 *     recomputed per function.
 *  2. There is no do-while. `begin ... end while` exists but is discouraged
 *     and interacts badly with `next`, so this emits `loop do` plus a trailing
 *     `break unless`, which keeps the condition instead of dropping it.
 *  3. `each do |i|` gives the loop variable a fresh binding. That is what a
 *     Ruby programmer writes, so it is what this emits, but when C declared
 *     the variable OUTSIDE the loop its value after the loop then differs —
 *     reported, not silently changed.
 *  4. `next` inside a desugared `ForC` or do-while skips the update and the
 *     condition test the same way it does in the Python backend, and is
 *     reported for the same reason.
 *  5. Parentheses are re-derived from RUBY's table, where `&` binds tighter
 *     than `==` and `|`/`^` share a level — neither of which is true in C.
 *     `a & b == c` has to come back out as `a & (b == c)`.
 *
 * Integer division stays `/`: Ruby's Integer#/ already returns an Integer, so
 * `7 / 2` is 3 as in C and there is nothing to repair. It FLOORS rather than
 * truncating, so it parts company with C on negative operands (C: -7/2 == -3,
 * Ruby: -4), as does `%`. The operator is still the right one to emit — the
 * divergence is reported where an operand is visibly negative, because no
 * other spelling of it would be more faithful.
 */
import type { Backend, EmitResult } from "../core/pipeline";
import type { Expr, FunctionDecl, IRType, Module, Param, Stmt, TopLevel } from "../core/ir";
import { warning, type Diagnostic } from "../core/diagnostics";

const INDENT = "  ";

/** Ruby value for a C declaration with no initializer (`int n;` → `n = 0`). */
function defaultFor(type: IRType): string {
  switch (type.tag) {
    case "Int":
      return "0";
    case "Float":
    case "Double":
      return "0.0";
    case "Bool":
      return "false";
    case "Char":
    case "String":
      return '""';
    case "Array":
      return "[]";
    default:
      return "nil";
  }
}

/* ------------------------------------------------------------ precedence -- */

/** Ruby's binding power, loosest first. Deliberately not C's table. */
const RB_PRECEDENCE: Record<string, number> = {
  "||": 3, "&&": 4,
  "==": 5, "!=": 5,
  "<": 6, "<=": 6, ">": 6, ">=": 6,
  "|": 7, "^": 7,
  "&": 8,
  "<<": 9, ">>": 9,
  "+": 10, "-": 10,
  "*": 11, "/": 11, "%": 11,
  "u-": 12, "u+": 12,
  "**": 13,
  "u!": 14, "u~": 14,
};

const TERNARY_PREC = 1;
const RANGE_PREC = 2;
const ATOM_PREC = 99;

/* -------------------------------------------------------- type inference -- */

/**
 * Ruby needs far less of this than a static target would; it is kept for the
 * two questions that do come up: is a `%` operand integral (so the floor/
 * truncate divergence applies), and was a `for` variable declared outside the
 * loop (so `each`'s fresh binding changes the meaning).
 */
type TypeEnv = Map<string, IRType>;

interface Scan {
  env: TypeEnv;
  /** Names introduced inside this function — these shadow a C global. */
  locals: Set<string>;
  /** ForRange variables that already existed: `each do |i|` rebinds them. */
  shadowed: Set<string>;
}

function collectTypes(stmts: Stmt[], scan: Scan): void {
  for (const s of stmts) {
    switch (s.tag) {
      case "VarDecl":
        scan.env.set(s.name, s.type);
        scan.locals.add(s.name);
        break;
      case "If":
        collectTypes(s.then, scan);
        if (s.otherwise) collectTypes(s.otherwise, scan);
        break;
      case "While":
      case "DoWhile":
        collectTypes(s.body, scan);
        break;
      case "ForRange":
        if (scan.env.has(s.varName)) scan.shadowed.add(s.varName);
        scan.env.set(s.varName, { tag: "Int" });
        scan.locals.add(s.varName);
        collectTypes(s.body, scan);
        break;
      case "ForC":
        if (s.init) collectTypes([s.init], scan);
        collectTypes(s.body, scan);
        break;
      default:
        break;
    }
  }
}

function isIntegral(e: Expr, env: TypeEnv): boolean {
  switch (e.tag) {
    case "Literal":
      return e.kind === "int" || e.kind === "char";
    case "Identifier": {
      const t = env.get(e.name);
      return t?.tag === "Int" || t?.tag === "Char";
    }
    case "Index": {
      const arr = e.array.tag === "Identifier" ? env.get(e.array.name) : undefined;
      return arr?.tag === "Array" && (arr.element.tag === "Int" || arr.element.tag === "Char");
    }
    case "Cast":
      return e.to.tag === "Int" || e.to.tag === "Char";
    case "Unary":
      return ["-", "+", "~"].includes(e.op) && isIntegral(e.operand, env);
    case "Binary":
      return (
        ["+", "-", "*", "/", "%", "&", "|", "^", "<<", ">>"].includes(e.op) &&
        isIntegral(e.left, env) &&
        isIntegral(e.right, env)
      );
    default:
      return false;
  }
}

/** Syntactically negative — the case where flooring and truncating differ. */
function maybeNegative(e: Expr): boolean {
  if (e.tag === "Unary" && e.op === "-") return true;
  return e.tag === "Literal" && e.kind === "int" && e.value.startsWith("-");
}

/* --------------------------------------------------------- emit expression -- */

interface Ctx {
  env: TypeEnv;
  diags: Diagnostic[];
  /** C globals NOT shadowed here: these need Ruby's `$` to cross into a def. */
  globalNames: Set<string>;
}

function checkDivision(e: Expr & { tag: "Binary" }, ctx: Ctx): void {
  if (e.op !== "/" && e.op !== "%") return;
  if (!isIntegral(e.left, ctx.env) || !isIntegral(e.right, ctx.env)) return;
  if (!maybeNegative(e.left) && !maybeNegative(e.right)) return;
  ctx.diags.push(
    warning(
      e.op === "/"
        ? "Ruby backend: Integer#/ floors where C truncates — they differ for negative operands."
        : "Ruby backend: `%` takes the sign of the divisor; C's takes the sign of the dividend.",
    ),
  );
}

/** `min` is the precedence the surrounding context requires; below it, parenthesise. */
function emitExpr(e: Expr, ctx: Ctx, min = 0): string {
  const wrap = (text: string, prec: number) => (prec < min ? `(${text})` : text);

  switch (e.tag) {
    case "Literal":
      if (e.kind === "bool") return e.value === "true" ? "true" : "false";
      if (e.kind === "char") return `"${e.value.slice(1, -1)}"`; // C 'a' → Ruby "a"
      return e.value;

    case "Identifier":
      if (e.name === "NULL") return "nil";
      // A top-level local cannot be seen from inside a def; a global can.
      return ctx.globalNames.has(e.name) ? `$${e.name}` : e.name;

    case "Binary": {
      checkDivision(e, ctx);
      const prec = RB_PRECEDENCE[e.op] ?? ATOM_PREC;
      // Left-associative: the right operand needs one more to stay grouped.
      const text = `${emitExpr(e.left, ctx, prec)} ${e.op} ${emitExpr(e.right, ctx, prec + 1)}`;
      return wrap(text, prec);
    }

    case "Unary": {
      if (!e.prefix) {
        // The frontend rewrites the statement form `i++` into `+= 1`, so
        // reaching here means the value was used — Ruby has no operator for it.
        ctx.diags.push(warning(`Ruby backend: '${e.op}' used as a value has no Ruby form.`));
        return emitExpr(e.operand, ctx, min);
      }
      if (e.op === "++" || e.op === "--") {
        ctx.diags.push(warning(`Ruby backend: prefix '${e.op}' has no Ruby form.`));
        return emitExpr(e.operand, ctx, min);
      }
      const prec = RB_PRECEDENCE["u" + e.op] ?? ATOM_PREC;
      return wrap(`${e.op}${emitExpr(e.operand, ctx, prec)}`, prec);
    }

    case "Index":
      // The one thing about arrays that needs no translation at all.
      return `${emitExpr(e.array, ctx, ATOM_PREC)}[${emitExpr(e.index, ctx, 0)}]`;

    case "Conditional":
      return wrap(
        `${emitExpr(e.cond, ctx, TERNARY_PREC + 1)} ? ${emitExpr(e.then, ctx, TERNARY_PREC + 1)} : ${emitExpr(e.otherwise, ctx, TERNARY_PREC + 1)}`,
        TERNARY_PREC,
      );

    case "ArrayAlloc":
      // `Array.new(n, 0)` and not `[0] * n`: the same thing, but this is the
      // spelling that says "n slots of a default", which is what C declared.
      return e.size ? `Array.new(${emitExpr(e.size, ctx, 0)}, ${defaultFor(e.element)})` : "[]";

    case "Cast": {
      const method =
        e.to.tag === "Int" || e.to.tag === "Char" ? "to_i"       // truncates toward zero, as C does
        : e.to.tag === "Float" || e.to.tag === "Double" ? "to_f"
        : e.to.tag === "String" ? "to_s"
        : null;
      if (method) return `${emitExpr(e.expr, ctx, ATOM_PREC)}.${method}`;
      if (e.to.tag === "Bool") {
        // Ruby has no Boolean(); C's (bool)x is a test against zero, and in
        // Ruby 0 is truthy, so the comparison cannot be dropped.
        return wrap(`${emitExpr(e.expr, ctx, RB_PRECEDENCE["!="])} != 0`, RB_PRECEDENCE["!="]);
      }
      return emitExpr(e.expr, ctx, min); // pointer casts say nothing here
    }

    case "Call":
      return emitCallExpr(e, ctx);

    case "RawExpr":
      return e.text;
  }
}

/* -------------------------------------------------------------- intrinsics -- */

/** Ruby interpolates `#{`, `#$` and `#@`, so a literal `#` before one escapes. */
const escapeText = (text: string) => text.replace(/#(?=[{$@])/g, "\\#");

interface Segment {
  text: string;
  /** The conversion spec that follows `text`, if any. */
  spec?: string;
}

/**
 * Split a C format string into literal runs and conversion specs. C's length
 * modifiers (`%lld`) are dropped: Ruby's `format` rejects them, and the width
 * and precision it does understand are kept exactly.
 */
function parseFormat(fmt: string): Segment[] {
  const inner = fmt.slice(1, -1); // drop the surrounding quotes
  const segments: Segment[] = [];
  let text = "";

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];

    if (ch === "\\") {
      text += ch + (inner[i + 1] ?? "");
      i++;
      continue;
    }
    if (ch !== "%") {
      text += ch;
      continue;
    }
    if (inner[i + 1] === "%") {
      text += "%";
      i++;
      continue;
    }

    let j = i + 1;
    let spec = "%";
    while (j < inner.length && /[-+ 0#]/.test(inner[j])) spec += inner[j++];
    while (j < inner.length && /[0-9*]/.test(inner[j])) spec += inner[j++];
    if (inner[j] === ".") {
      spec += inner[j++];
      while (j < inner.length && /[0-9*]/.test(inner[j])) spec += inner[j++];
    }
    while (j < inner.length && /[hlLqjzt]/.test(inner[j])) j++; // Ruby rejects these
    spec += inner[j] ?? "d";

    segments.push({ text, spec });
    text = "";
    i = j;
  }

  segments.push({ text });
  return segments;
}

/** A spec interpolation reproduces exactly: no width, no precision, no float. */
const isPlain = (spec: string) => /^%[dis]$/.test(spec);

/**
 * `printf("%d items\n", n)` → `puts "#{n} items"`. Interpolation is the Ruby
 * way to say this, but it cannot honour a width or a float's precision, so
 * anything beyond a plain `%d`/`%i`/`%s` falls back to `format`, which takes
 * C's specs as they are. `printf` writes no newline of its own and `puts`
 * adds one, so the absence of a trailing `\n` picks `print` instead.
 */
function emitPrintf(fmt: string, args: string[]): string {
  const segments = parseFormat(fmt);
  const specs = segments.filter((s) => s.spec).map((s) => s.spec as string);

  const last = segments[segments.length - 1];
  const newline = last.text.endsWith("\\n");
  if (newline) last.text = last.text.slice(0, -2);
  const call = (text: string) => (newline ? `puts ${text}` : `print ${text}`);

  if (specs.length === 0) return call(`"${escapeText(last.text)}"`);

  if (!specs.every(isPlain)) {
    const body = segments.map((s) => escapeText(s.text) + (s.spec ?? "")).join("");
    return call(`format("${body}"${args.length ? ", " + args.join(", ") : ""})`);
  }

  // `printf("%d\n", x)` reads better as `puts x` than `puts "#{x}"`.
  if (specs.length === 1 && segments.length === 2 && !segments[0].text && !last.text) {
    return call(args[0] ?? '""');
  }

  const body = segments
    .map((s, k) => escapeText(s.text) + (s.spec ? `#{${args[k] ?? ""}}` : ""))
    .join("");
  return call(`"${body}"`);
}

/** `scanf("%d %d", &a, &b)` → the matching `gets` reads. */
function scanfLines(fmt: string, targets: string[]): string[] {
  const specs = parseFormat(fmt)
    .filter((s) => s.spec)
    .map((s) => s.spec as string);
  const convert = (spec: string | undefined): "to_i" | "to_f" | "chomp" => {
    const c = spec?.slice(-1) ?? "d";
    if (/[fgeEG]/.test(c)) return "to_f";
    if (/[diuxXo]/.test(c)) return "to_i";
    return "chomp";
  };

  if (targets.length === 1) {
    return [`${targets[0]} = gets.${convert(specs[0])}`];
  }

  const methods = targets.map((_, k) => convert(specs[k]));
  if (methods.every((m) => m === methods[0] && m !== "chomp")) {
    return [`${targets.join(", ")} = gets.split.map(&:${methods[0]})`];
  }
  const lines = ["_in = gets.split"];
  targets.forEach((name, k) => {
    lines.push(`${name} = _in[${k}]${methods[k] === "chomp" ? "" : `.${methods[k]}`}`);
  });
  return lines;
}

/** Calls that are statements in their own right (they may emit several lines). */
function emitCallStmt(e: Expr & { tag: "Call" }, ctx: Ctx): string[] {
  const fmtLiteral =
    e.args[0]?.tag === "Literal" && e.args[0].kind === "string" ? e.args[0].value : null;

  if (e.callee === "printf" && fmtLiteral) {
    return [emitPrintf(fmtLiteral, e.args.slice(1).map((a) => emitExpr(a, ctx, 0)))];
  }
  if (e.callee === "scanf" && fmtLiteral && e.args.length > 1) {
    return scanfLines(fmtLiteral, e.args.slice(1).map((a) => emitExpr(a, ctx, ATOM_PREC)));
  }
  return [emitCallExpr(e, ctx)];
}

/** Calls used for their value. */
function emitCallExpr(e: Expr & { tag: "Call" }, ctx: Ctx): string {
  const args = e.args.map((a) => emitExpr(a, ctx, 0));
  const receiver = (fallback: string) =>
    e.args[0] ? emitExpr(e.args[0], ctx, ATOM_PREC) : fallback;

  switch (e.callee) {
    case "puts":
      return `puts ${args[0] ?? '""'}`;
    case "printf":
      // No literal format (a variable) — stay honest rather than guess.
      return `print ${args.join(", ")}`;
    case "strlen": {
      const arg = e.args[0];
      if (arg?.tag === "Identifier" && ctx.env.get(arg.name)?.tag === "Array") {
        // `char s[10]` is a C string; here it is a 10-element Array, so
        // `.length` counts slots, not characters up to the NUL.
        ctx.diags.push(
          warning(`Ruby backend: '${arg.name}' is a char array, not a String — '.length' counts slots.`),
        );
      }
      return `${receiver('""')}.length`;
    }
    case "abs":
    case "fabs":
      return `${receiver("0")}.abs`;
    case "sqrt":
      return `Math.sqrt(${args[0] ?? "0"})`;
    case "pow":
      return `(${args[0] ?? "0"} ** ${args[1] ?? "0"})`;
    case "malloc":
    case "calloc":
      ctx.diags.push(warning(`Ruby backend: '${e.callee}' dropped — use an Array; Ruby manages memory.`));
      return "[]";
    case "free":
      ctx.diags.push(warning("Ruby backend: 'free' dropped — Ruby is garbage-collected."));
      return "nil";
    default:
      return `${e.callee}(${args.join(", ")})`;
  }
}

/* ---------------------------------------------------------- emit statement -- */

/** `continue` belonging to THIS loop — a nested loop's belongs to that loop. */
function containsContinue(stmts: Stmt[]): boolean {
  return stmts.some((s) => {
    switch (s.tag) {
      case "Continue":
        return true;
      case "If":
        return containsContinue(s.then) || containsContinue(s.otherwise ?? []);
      default:
        return false;
    }
  });
}

/** Constant-fold `end ± 1` so a descending bound emits 1, not `0 + 1`. */
function shiftBound(end: Expr, by: number, ctx: Ctx): string {
  if (end.tag === "Literal" && end.kind === "int" && /^-?\d+$/.test(end.value)) {
    return String(Number(end.value) + by);
  }
  const text = emitExpr(end, ctx, RB_PRECEDENCE["+"]);
  return by > 0 ? `${text} + ${by}` : `${text} - ${Math.abs(by)}`;
}

function emitStmt(s: Stmt, indent: string, out: string[], ctx: Ctx, dropReturn: boolean): void {
  const inner = indent + INDENT;

  switch (s.tag) {
    case "VarDecl": {
      let init = s.init ? emitExpr(s.init, ctx, 0) : defaultFor(s.type);
      if (s.type.tag === "Array" && s.init && s.init.tag !== "ArrayAlloc" && !init.startsWith("[")) {
        // An array declared with an element list (`int a[] = {1, 2, 3}`) does
        // not reach this backend as one, so the Array is built from whatever
        // did arrive and the gap is reported instead of being hidden.
        ctx.diags.push(
          warning(`Ruby backend: the initializer list for '${s.name}' did not survive parsing — check the array.`),
        );
        init = `[${init}]`;
      }
      out.push(indent + `${ctx.globalNames.has(s.name) ? "$" : ""}${s.name} = ${init}`);
      break;
    }

    case "Assign":
      // Every compound operator C has, Ruby has, with the same meaning.
      out.push(indent + `${emitExpr(s.target, ctx, ATOM_PREC)} ${s.op} ${emitExpr(s.value, ctx, 0)}`);
      break;

    case "ExprStmt":
      if (s.expr.tag === "Call") {
        for (const line of emitCallStmt(s.expr, ctx)) out.push(indent + line);
      } else {
        out.push(indent + emitExpr(s.expr, ctx, 0));
      }
      break;

    case "If": {
      out.push(indent + `if ${emitExpr(s.cond, ctx, 0)}`);
      for (const st of s.then) emitStmt(st, inner, out, ctx, dropReturn);
      let otherwise = s.otherwise;
      // `else { if … }` collapses into `elsif` for as long as the chain runs.
      while (otherwise && otherwise.length === 1 && otherwise[0].tag === "If") {
        const chained = otherwise[0];
        out.push(indent + `elsif ${emitExpr(chained.cond, ctx, 0)}`);
        for (const st of chained.then) emitStmt(st, inner, out, ctx, dropReturn);
        otherwise = chained.otherwise;
      }
      if (otherwise && otherwise.length > 0) {
        out.push(indent + "else");
        for (const st of otherwise) emitStmt(st, inner, out, ctx, dropReturn);
      }
      out.push(indent + "end");
      break;
    }

    case "While":
      out.push(indent + `while ${emitExpr(s.cond, ctx, 0)}`);
      for (const st of s.body) emitStmt(st, inner, out, ctx, dropReturn);
      out.push(indent + "end");
      break;

    case "DoWhile":
      // `begin ... end while cond` is the literal do-while, but it is
      // discouraged and `next` cannot be used inside it. `loop do` with a
      // trailing guard keeps the condition and stays idiomatic.
      out.push(indent + "loop do");
      for (const st of s.body) emitStmt(st, inner, out, ctx, dropReturn);
      out.push(inner + `break unless ${emitExpr(s.cond, ctx, 0)}`);
      out.push(indent + "end");
      if (containsContinue(s.body)) {
        ctx.diags.push(
          warning("Ruby backend: `next` in this do/while skips the condition test — the loop may not terminate."),
        );
      }
      break;

    case "ForRange": {
      const step = s.step.tag === "Literal" ? Number(s.step.value) : 1;
      // Inside the explicit parens, anything looser than a range would be
      // swallowed by the `..`, so the operands are emitted above its level.
      const start = emitExpr(s.start, ctx, RANGE_PREC + 1);
      const dots = s.inclusive ? ".." : "...";
      let header: string;

      if (step > 0) {
        // The IR's `inclusive` IS Ruby's `..` versus `...`; no arithmetic.
        const range = `(${start}${dots}${emitExpr(s.end, ctx, RANGE_PREC + 1)})`;
        header = step === 1 ? `${range}.each` : `${range}.step(${step})`;
      } else {
        // A descending range is empty in Ruby, so count with Integer#step —
        // whose limit is inclusive, hence the shift for an exclusive bound.
        const limit = s.inclusive ? emitExpr(s.end, ctx, 0) : shiftBound(s.end, 1, ctx);
        header = `${start}.step(${limit}, ${step})`;
      }

      out.push(indent + `${header} do |${s.varName}|`);
      for (const st of s.body) emitStmt(st, inner, out, ctx, dropReturn);
      out.push(indent + "end");
      break;
    }

    case "ForC": {
      // init + while + trailing update, as in the Python backend — and with
      // the same hazard: `next` skips the update, so it is reported.
      if (s.init) emitStmt(s.init, indent, out, ctx, dropReturn);
      out.push(indent + `while ${s.cond ? emitExpr(s.cond, ctx, 0) : "true"}`);
      for (const st of s.body) emitStmt(st, inner, out, ctx, dropReturn);
      if (s.update) emitStmt(s.update, inner, out, ctx, dropReturn);
      out.push(indent + "end");
      if (s.update && containsContinue(s.body)) {
        ctx.diags.push(
          warning("Ruby backend: `next` in this for-loop skips the update — the loop may not terminate."),
        );
      }
      break;
    }

    case "Return":
      if (!dropReturn) {
        out.push(indent + (s.value ? `return ${emitExpr(s.value, ctx, 0)}` : "return"));
      }
      break;

    case "Break":
      out.push(indent + "break");
      break;

    case "Continue":
      out.push(indent + "next");
      break;

    case "RawStmt":
      out.push(indent + `# TODO: ${s.text}`); // visibly flags what's unmodeled
      break;
  }
}

/* ----------------------------------------------------------- emit function -- */

function emitFunction(fn: FunctionDecl, out: string[], ctx: Ctx): void {
  if (fn.isEntry) {
    // main(): Ruby's entry point is the file itself, so the body flattens to
    // top level and its `return 0` goes away.
    for (const st of fn.body) emitStmt(st, "", out, ctx, true);
    return;
  }
  const params = fn.params.map((p) => p.name).join(", ");
  out.push(`def ${fn.name}${params ? `(${params})` : ""}`);
  for (const st of fn.body) emitStmt(st, INDENT, out, ctx, false);
  out.push("end");
}

/* ------------------------------------------------------------------ export -- */

export const rubyBackend: Backend = {
  id: "ruby",
  emit(ir: Module): EmitResult {
    const out: string[] = [];
    const diags: Diagnostic[] = [];

    const globals: TypeEnv = new Map();
    for (const top of ir.body) {
      if (top.tag === "GlobalVar") globals.set(top.name, top.type);
    }

    // A method call resolves when it runs, so order normally does not matter
    // — except that main is flattened in place and runs before any `def`
    // below it has been evaluated.
    const entryAt = ir.body.findIndex((t: TopLevel) => t.tag === "FunctionDecl" && t.isEntry);
    if (entryAt >= 0 && ir.body.slice(entryAt + 1).some((t: TopLevel) => t.tag === "FunctionDecl")) {
      diags.push(
        warning("Ruby backend: main is flattened in place and runs before methods defined after it exist."),
      );
    }

    let lastWasFunction = false;
    for (const top of ir.body) {
      const isFunction = top.tag === "FunctionDecl";
      if (out.length > 0 && (isFunction || lastWasFunction)) out.push("");

      if (top.tag === "FunctionDecl") {
        const scan: Scan = { env: new Map(globals), locals: new Set(), shadowed: new Set() };
        top.params.forEach((p: Param) => {
          scan.env.set(p.name, p.type);
          scan.locals.add(p.name);
        });
        collectTypes(top.body, scan);
        for (const name of scan.shadowed) {
          diags.push(
            warning(`Ruby backend: the block parameter '${name}' is a fresh binding, so its value after the loop is unchanged.`),
          );
        }
        // A parameter or local of the same name wins, exactly as in C.
        const globalNames = new Set([...globals.keys()].filter((g) => !scan.locals.has(g)));
        emitFunction(top, out, { env: scan.env, diags, globalNames });
      } else {
        const globalNames = new Set(globals.keys());
        const ctx: Ctx = { env: globals, diags, globalNames };
        out.push(`$${top.name} = ${top.init ? emitExpr(top.init, ctx, 0) : defaultFor(top.type)}`);
      }
      lastWasFunction = isFunction;
    }

    const code = out.join("\n").replace(/[ \t]+$/gm, "");
    return { code: (code.trim() ? code : "# (nothing to translate)") + "\n", diagnostics: diags };
  },
};
