/**
 * LUA BACKEND  —  IR Module  ─▶  Lua 5.3+ source
 * =====================================================================
 * THE INDEXING DECISION comes first, because the rest of the file depends on
 * it. Lua tables conventionally start at 1, C arrays at 0. There are only two
 * consistent strategies, and only one of them is safe:
 *
 *   (a) shift the LOOP     — emit `for i = 1, n` and index `a[i]` bare;
 *   (b) shift the SUBSCRIPT — keep every C value exactly as C computed it and
 *                             add the offset at the point of indexing: `a[i + 1]`.
 *
 * This backend does (b). (a) is a trap, because an index variable is never
 * ONLY an index: the same `i` gets printed, compared, multiplied, returned and
 * stored, so a loop rewritten to run 1..n makes `printf("%d", i)` print
 * numbers one higher than the C program printed — a silently different program
 * that still looks right. The 0-vs-1 disagreement exists at exactly one place,
 * the subscript, so that is the only place it is repaired. `emitIndexOffset`
 * is the single point of truth for it and folds the arithmetic (`a[0]`→`a[1]`,
 * `a[i]`→`a[i + 1]`, `a[i - 1]`→`a[i]`) so the result still reads like
 * hand-written Lua. Allocation follows the same convention: `c_array(n, 0)`
 * fills slots 1..n, which is what `#t` and `ipairs` expect.
 *
 * The consequence to remember: loop bounds are NOT touched for indexing's
 * sake. A C loop over `0 .. n-1` stays a loop over `0 .. n-1`.
 *
 * The other things Lua gets to be difficult about, all handled below:
 *
 *  - The numeric `for` limit is INCLUSIVE. An exclusive IR `ForRange` must
 *    become `stop - 1` (or `stop + 1` counting down), or the loop runs one
 *    iteration too many. See `ForRange` in `emitStmt`.
 *  - `^` is EXPONENTIATION, not xor. C's `a ^ b` is Lua's `a ~ b`, and C's
 *    unary `~` stays `~`. Mapping `^` straight through would silently compute
 *    a power — which is why the operator table is rebuilt here rather than
 *    inherited from C.
 *  - `/` is always float division; integer division is `//`. Same `isIntegral`
 *    trick as lib/backends/python.ts.
 *  - There is no `continue`. The accepted encoding is a forward `goto` to a
 *    `::continue::` label at the end of the loop body, emitted only when the
 *    body actually needs it (a stray label is legal but noise).
 *  - There is no compound assignment and no unary `+`.
 *  - `do`/`while` maps onto `repeat ... until`, which is a real do-while, so
 *    the condition survives — negated, and negated by flipping the comparison
 *    where that is possible so the output reads naturally.
 *
 * Known divergences that CANNOT be repaired here, and are reported as
 * diagnostics instead of being papered over: `//` and `%` floor where C
 * truncates, so they differ on negative operands; and `string.format("%d", x)`
 * raises on a non-integral float where C would truncate.
 */
import type { Backend, EmitResult } from "../core/pipeline";
import type { Expr, FunctionDecl, IRType, Module, Param, Stmt } from "../core/ir";
import { warning, type Diagnostic } from "../core/diagnostics";

const INDENT = "  ";

/** Lua value for a C declaration with no initializer (`int n;` → `local n = 0`). */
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
      return "{}";
    default:
      return "nil";
  }
}

/* ------------------------------------------------------------ precedence -- */

/**
 * Lua's binding power, loosest first. Two rows differ from C in ways that
 * change meaning rather than only layout: `~` (xor) sits between `|` and `&`
 * where C puts `^`, and the comparisons bind LOOSER than every bitwise
 * operator, where C binds `&` looser than `==`. Re-deriving the parentheses
 * from this table is what keeps `a & b == c` meaning what it meant in C.
 */
const LUA_PRECEDENCE: Record<string, number> = {
  "or": 1, "and": 2,
  "<": 3, ">": 3, "<=": 3, ">=": 3, "~=": 3, "==": 3,
  "|": 4, "~": 5, "&": 6,
  "<<": 7, ">>": 7,
  "..": 8,
  "+": 9, "-": 9,
  "*": 10, "/": 10, "//": 10, "%": 10,
  "not": 11, "u-": 11, "u~": 11, "u#": 11,
  "^": 12,
};

const ATOM_PREC = 99;

/** The operators whose spelling has to change to keep the C meaning. */
const C_TO_LUA_BINARY: Record<string, string> = {
  "&&": "and",
  "||": "or",
  "!=": "~=",
  "^": "~", // C xor; Lua's `^` is a power
};

/** Flipped comparisons, for negating a do-while condition without `not`. */
const NEGATED: Record<string, string> = {
  "<": ">=", "<=": ">", ">": "<=", ">=": "<", "==": "~=", "~=": "==", "!=": "==",
};

/* -------------------------------------------------------- type inference -- */

/**
 * A local name → type map, built per function. Lua is dynamically typed, so
 * this exists for exactly two decisions: `/` vs `//`, and whether an `Index`
 * is a table subscript or a `string.sub` (Lua strings are not tables, so
 * `s[i]` is silently `nil` — the one place a missing type would produce code
 * that runs and does nothing).
 */
type TypeEnv = Map<string, IRType>;

interface Scan {
  env: TypeEnv;
  /** ForRange variables that already existed: Lua's loop variable shadows them. */
  shadowed: Set<string>;
}

function collectTypes(stmts: Stmt[], scan: Scan): void {
  for (const s of stmts) {
    switch (s.tag) {
      case "VarDecl":
        scan.env.set(s.name, s.type);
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
      // `/` is excluded on purpose: it is emitted as `//` only when BOTH sides
      // are integral, and `a / b` as a sub-expression may already be a float.
      return (
        ["+", "-", "*", "%", "&", "|", "^", "<<", ">>"].includes(e.op) &&
        isIntegral(e.left, env) &&
        isIntegral(e.right, env)
      );
    default:
      return false;
  }
}

/** True for an expression Lua would treat as false/nil — see `Conditional`. */
function mayBeFalsy(e: Expr, env: TypeEnv): boolean {
  switch (e.tag) {
    case "Literal":
      return e.kind === "bool";
    case "Identifier":
      return e.name === "NULL" || env.get(e.name)?.tag === "Bool";
    case "Unary":
      return e.op === "!";
    case "Binary":
      return ["==", "!=", "<", "<=", ">", ">=", "&&", "||"].includes(e.op);
    case "Cast":
      return e.to.tag === "Bool";
    default:
      return false;
  }
}

/** Syntactically negative, i.e. a case where floor and truncate disagree. */
function maybeNegative(e: Expr): boolean {
  if (e.tag === "Unary" && e.op === "-") return true;
  return e.tag === "Literal" && e.kind === "int" && e.value.startsWith("-");
}

function containsCall(e: Expr): boolean {
  switch (e.tag) {
    case "Call":
      return true;
    case "Binary":
      return containsCall(e.left) || containsCall(e.right);
    case "Unary":
      return containsCall(e.operand);
    case "Index":
      return containsCall(e.array) || containsCall(e.index);
    case "Conditional":
      return containsCall(e.cond) || containsCall(e.then) || containsCall(e.otherwise);
    case "Cast":
      return containsCall(e.expr);
    default:
      return false;
  }
}

/* --------------------------------------------------------- emit expression -- */

interface Ctx {
  env: TypeEnv;
  diags: Diagnostic[];
  /** Prelude helpers this module turned out to need. */
  needs: Set<"array" | "trunc">;
}

function binaryOp(e: Expr & { tag: "Binary" }, ctx: Ctx): string {
  const mapped = C_TO_LUA_BINARY[e.op];
  if (mapped) return mapped;

  if (e.op === "/" && isIntegral(e.left, ctx.env) && isIntegral(e.right, ctx.env)) {
    // Lua's `/` is always float division, so integral `/` must become `//`.
    if (maybeNegative(e.left) !== maybeNegative(e.right)) {
      ctx.diags.push(
        warning("Lua backend: `//` floors where C's `/` truncates — they differ for negative operands."),
      );
    }
    return "//";
  }
  if (e.op === "%" && (maybeNegative(e.left) || maybeNegative(e.right))) {
    ctx.diags.push(
      warning("Lua backend: `%` takes the sign of the divisor; C's takes the sign of the dividend."),
    );
  }
  return e.op;
}

/**
 * C's 0-based subscript → Lua's 1-based one. THE one place the offset is
 * applied (see the file header). The folding is cosmetic, not semantic: it
 * only keeps `a[0]` from being emitted as `a[0 + 1]`.
 */
function emitIndexOffset(index: Expr, ctx: Ctx): string {
  if (index.tag === "Literal" && index.kind === "int" && /^\d+$/.test(index.value)) {
    return String(Number(index.value) + 1);
  }
  if (
    index.tag === "Binary" &&
    (index.op === "+" || index.op === "-") &&
    index.right.tag === "Literal" &&
    index.right.kind === "int" &&
    /^\d+$/.test(index.right.value)
  ) {
    const by = Number(index.right.value) * (index.op === "-" ? -1 : 1) + 1;
    const left = emitExpr(index.left, ctx, LUA_PRECEDENCE["+"]);
    if (by === 0) return left;
    return by > 0 ? `${left} + ${by}` : `${left} - ${-by}`;
  }
  return `${emitExpr(index, ctx, LUA_PRECEDENCE["+"])} + 1`;
}

/** `min` is the precedence the surrounding context requires; below it, parenthesise. */
function emitExpr(e: Expr, ctx: Ctx, min = 0): string {
  const wrap = (text: string, prec: number) => (prec < min ? `(${text})` : text);

  switch (e.tag) {
    case "Literal":
      if (e.kind === "bool") return e.value === "true" ? "true" : "false";
      if (e.kind === "char") return `"${e.value.slice(1, -1)}"`; // C 'a' → Lua "a"
      return e.value;

    case "Identifier":
      return e.name === "NULL" ? "nil" : e.name;

    case "Binary": {
      const op = binaryOp(e, ctx);
      const prec = LUA_PRECEDENCE[op] ?? ATOM_PREC;
      // Left-associative: the right operand needs one more to stay grouped.
      const text = `${emitExpr(e.left, ctx, prec)} ${op} ${emitExpr(e.right, ctx, prec + 1)}`;
      return wrap(text, prec);
    }

    case "Unary": {
      if (!e.prefix) {
        // The frontend rewrites the statement form `i++` into `+= 1`, so
        // reaching here means the value was used — Lua has no expression for it.
        ctx.diags.push(warning(`Lua backend: '${e.op}' used as a value has no Lua form.`));
        return emitExpr(e.operand, ctx, min);
      }
      if (e.op === "!") {
        const prec = LUA_PRECEDENCE["not"];
        return wrap(`not ${emitExpr(e.operand, ctx, prec)}`, prec);
      }
      if (e.op === "++" || e.op === "--") {
        ctx.diags.push(warning(`Lua backend: prefix '${e.op}' has no Lua form.`));
        return emitExpr(e.operand, ctx, min);
      }
      // Lua has no unary plus at all; in C it is a no-op on numbers.
      if (e.op === "+") return emitExpr(e.operand, ctx, min);
      const prec = LUA_PRECEDENCE["u" + e.op] ?? ATOM_PREC;
      return wrap(`${e.op}${emitExpr(e.operand, ctx, prec)}`, prec);
    }

    case "Index": {
      const arrType = e.array.tag === "Identifier" ? ctx.env.get(e.array.name) : undefined;
      const at = emitIndexOffset(e.index, ctx);
      // `Char` and not `Array` means a `char *` whose pointer the frontend
      // dropped: a scalar char cannot be subscripted, so this is a C string.
      if (arrType?.tag === "String" || arrType?.tag === "Char") {
        // Lua strings are not tables: `s[i]` would quietly be nil. A one-char
        // substring is the faithful reading of C's `s[i]`, and 1-based too.
        if (containsCall(e.index)) {
          ctx.diags.push(
            warning("Lua backend: string subscript evaluates its index twice (string.sub takes a range)."),
          );
        }
        return `string.sub(${emitExpr(e.array, ctx, 0)}, ${at}, ${at})`;
      }
      return `${emitExpr(e.array, ctx, ATOM_PREC)}[${at}]`;
    }

    case "Conditional": {
      // Lua has no ternary. `c and a or b` is the idiom and is correct for
      // every value except false/nil in the then-branch, where it silently
      // yields the else-branch — so that case is reported rather than hidden.
      if (mayBeFalsy(e.then, ctx.env)) {
        ctx.diags.push(
          warning("Lua backend: `cond and a or b` returns b when a is false/nil — rewrite as an if-statement."),
        );
      }
      const text =
        `${emitExpr(e.cond, ctx, LUA_PRECEDENCE["and"])} and ` +
        `${emitExpr(e.then, ctx, LUA_PRECEDENCE["and"] + 1)} or ` +
        `${emitExpr(e.otherwise, ctx, LUA_PRECEDENCE["or"] + 1)}`;
      return wrap(text, LUA_PRECEDENCE["or"]);
    }

    case "ArrayAlloc":
      if (!e.size) return "{}";
      // A table constructor cannot fill n slots, and leaving them nil would
      // turn a read-before-write into an arithmetic error instead of a 0.
      ctx.needs.add("array");
      return `c_array(${emitExpr(e.size, ctx, 0)}, ${defaultFor(e.element)})`;

    case "Cast": {
      switch (e.to.tag) {
        case "Int":
        case "Char":
          // math.floor is NOT C's cast: it rounds -1.5 to -2, C gives -1.
          ctx.needs.add("trunc");
          return `c_trunc(${emitExpr(e.expr, ctx, 0)})`;
        case "Float":
        case "Double":
          // `(float)a / b` exists precisely to stop integer division; adding
          // 0.0 makes it a float in Lua 5.3+ and keeps `/` out of `//`.
          return wrap(`${emitExpr(e.expr, ctx, LUA_PRECEDENCE["+"])} + 0.0`, LUA_PRECEDENCE["+"]);
        case "Bool":
          return wrap(`${emitExpr(e.expr, ctx, LUA_PRECEDENCE["~="])} ~= 0`, LUA_PRECEDENCE["~="]);
        default:
          return emitExpr(e.expr, ctx, min); // pointer casts say nothing here
      }
    }

    case "Call":
      return emitCallExpr(e, ctx);

    case "RawExpr":
      return e.text;
  }
}

/* -------------------------------------------------------------- intrinsics -- */

/**
 * Lua's `string.format` takes C's conversion specifiers, so the format string
 * survives almost intact — but it rejects C's length modifiers (`%lld`), so
 * the string is walked rather than copied, and the modifiers dropped.
 */
function parseFormat(fmt: string): { body: string; specs: string[] } {
  const inner = fmt.slice(1, -1); // drop the surrounding quotes
  let body = "";
  const specs: string[] = [];

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];

    if (ch === "\\") {
      body += ch + (inner[i + 1] ?? "");
      i++;
      continue;
    }
    if (ch !== "%") {
      body += ch;
      continue;
    }
    if (inner[i + 1] === "%") {
      body += "%%";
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
    while (j < inner.length && /[hlLqjzt]/.test(inner[j])) j++; // Lua rejects these
    spec += inner[j] ?? "d";

    body += spec;
    specs.push(spec);
    i = j;
  }

  return { body, specs };
}

/**
 * `printf("%d items\n", n)` → `print(string.format("%d items", n))`, and
 * without a trailing newline `io.write(...)` — C's printf adds nothing of its
 * own, Lua's `print` adds a newline, so the choice of call IS the newline.
 */
function emitPrintf(fmt: string, args: string[]): string {
  // Only `body` is rebuilt below; `specs` is read-only, so they are bound
  // separately to keep each as tight as it can be.
  const parsed = parseFormat(fmt);
  const specs = parsed.specs;
  let body = parsed.body;

  const newline = body.endsWith("\\n");
  if (newline) body = body.slice(0, -2);
  const call = (text: string) => (newline ? `print(${text})` : `io.write(${text})`);

  // A format that is nothing but one plain conversion reads better unwrapped;
  // `print`/`io.write` already stringify a number. Width and precision specs
  // are excluded — those only `string.format` can honour.
  if (specs.length === 1 && body === specs[0] && /^%[dics]$/.test(specs[0])) {
    return call(args[0] ?? '""');
  }
  if (specs.length === 0) return call(`"${body}"`);
  return call(`string.format("${body}"${args.length ? ", " + args.join(", ") : ""})`);
}

/**
 * `scanf("%d %d", &a, &b)` → `a, b = io.read("n", "n")`. io.read's "n" skips
 * leading whitespace, so several numbers on one line read correctly.
 */
function scanfLines(fmt: string, targets: string[]): string[] {
  const { specs } = parseFormat(fmt);
  const formatOf = (spec: string | undefined): string =>
    /[diuxXofgeEG]/.test(spec?.slice(-1) ?? "d") ? '"n"' : '"l"';

  const reads = targets.map((_, k) => formatOf(specs[k]));
  return [`${targets.join(", ")} = io.read(${reads.join(", ")})`];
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

  switch (e.callee) {
    case "puts":
      return `print(${args[0] ?? '""'})`;
    case "printf":
      // No literal format (a variable) — stay honest rather than guess.
      return `io.write(${args.join(", ")})`;
    case "strlen": {
      const arg = e.args[0];
      if (arg?.tag === "Identifier" && ctx.env.get(arg.name)?.tag === "Array") {
        // `char s[10]` is a C string; here it is a table of 10 slots, so `#s`
        // counts slots, not characters up to the NUL. There is no Lua value
        // that is both, so say so.
        ctx.diags.push(
          warning(`Lua backend: '${arg.name}' is a char array, not a Lua string — '#' counts slots, not characters.`),
        );
      }
      return `#${arg ? emitExpr(arg, ctx, LUA_PRECEDENCE["u#"]) : '""'}`;
    }
    case "abs":
    case "fabs":
      return `math.abs(${args[0] ?? "0"})`;
    case "sqrt":
      return `math.sqrt(${args[0] ?? "0"})`;
    case "pow":
      return `(${args[0] ?? "0"} ^ ${args[1] ?? "0"})`;
    case "malloc":
    case "calloc":
      ctx.diags.push(warning(`Lua backend: '${e.callee}' dropped — use a table; Lua manages memory.`));
      return "{}";
    case "free":
      ctx.diags.push(warning("Lua backend: 'free' dropped — Lua is garbage-collected."));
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

/** Constant-fold `end ± 1` so an exclusive bound emits 4, not `5 - 1`. */
function shiftBound(end: Expr, by: number, ctx: Ctx): string {
  if (end.tag === "Literal" && end.kind === "int" && /^-?\d+$/.test(end.value)) {
    return String(Number(end.value) + by);
  }
  const text = emitExpr(end, ctx, LUA_PRECEDENCE["+"]);
  return by > 0 ? `${text} + ${by}` : `${text} - ${Math.abs(by)}`;
}

/** `until not (x < 5)` is correct but `until x >= 5` is what a person writes. */
function emitNegated(cond: Expr, ctx: Ctx): string {
  if (cond.tag === "Binary" && NEGATED[cond.op]) {
    const op = NEGATED[cond.op];
    const prec = LUA_PRECEDENCE[op];
    return `${emitExpr(cond.left, ctx, prec)} ${op} ${emitExpr(cond.right, ctx, prec + 1)}`;
  }
  return `not ${emitExpr(cond, ctx, LUA_PRECEDENCE["not"])}`;
}

function emitStmt(s: Stmt, indent: string, out: string[], ctx: Ctx, dropReturn: boolean): void {
  const inner = indent + INDENT;

  switch (s.tag) {
    case "VarDecl": {
      let init = s.init ? emitExpr(s.init, ctx, 0) : defaultFor(s.type);
      if (s.type.tag === "Array" && s.init && s.init.tag !== "ArrayAlloc" && !init.startsWith("{")) {
        // An array declared with an element list (`int a[] = {1, 2, 3}`) does
        // not reach this backend as one, so the table is built from whatever
        // did arrive and the gap is reported instead of being hidden.
        ctx.diags.push(
          warning(`Lua backend: the initializer list for '${s.name}' did not survive parsing — check the table.`),
        );
        init = `{${init}}`;
      }
      out.push(indent + `local ${s.name} = ${init}`);
      break;
    }

    case "Assign": {
      if (
        s.target.tag === "Index" &&
        s.target.array.tag === "Identifier" &&
        ctx.env.get(s.target.array.name)?.tag === "String"
      ) {
        ctx.diags.push(
          warning("Lua backend: cannot assign to one character of a string — Lua strings are immutable."),
        );
      }
      const target = emitExpr(s.target, ctx, ATOM_PREC);
      if (s.op === "=") {
        out.push(indent + `${target} = ${emitExpr(s.value, ctx, 0)}`);
        break;
      }
      // Lua has no compound assignment. Rebuilding it as a Binary reuses the
      // operator mapping above, so `x ^= y` becomes `x = x ~ y` and `x /= y`
      // picks `//` when both sides are integral.
      const expanded: Expr = { tag: "Binary", op: s.op.slice(0, -1), left: s.target, right: s.value };
      out.push(indent + `${target} = ${emitExpr(expanded, ctx, 0)}`);
      break;
    }

    case "ExprStmt":
      if (s.expr.tag === "Call") {
        for (const line of emitCallStmt(s.expr, ctx)) out.push(indent + line);
      } else {
        // A bare non-call expression is not a statement in Lua.
        ctx.diags.push(warning("Lua backend: expression statement has no effect in Lua — dropped."));
        out.push(indent + `-- ${emitExpr(s.expr, ctx, 0)}`);
      }
      break;

    case "If": {
      out.push(indent + `if ${emitExpr(s.cond, ctx, 0)} then`);
      for (const st of s.then) emitStmt(st, inner, out, ctx, dropReturn);
      let otherwise = s.otherwise;
      // `else { if … }` collapses into `elseif` for as long as the chain runs.
      while (otherwise && otherwise.length === 1 && otherwise[0].tag === "If") {
        const chained = otherwise[0];
        out.push(indent + `elseif ${emitExpr(chained.cond, ctx, 0)} then`);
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
      out.push(indent + `while ${emitExpr(s.cond, ctx, 0)} do`);
      emitLoopBody(s.body, inner, out, ctx, dropReturn, undefined);
      out.push(indent + "end");
      break;

    case "DoWhile":
      // `repeat ... until` IS a do-while, so the condition is kept (negated)
      // rather than dropped: the body runs once before it is ever tested.
      out.push(indent + "repeat");
      emitLoopBody(s.body, inner, out, ctx, dropReturn, undefined);
      out.push(indent + `until ${emitNegated(s.cond, ctx)}`);
      break;

    case "ForRange": {
      const step = s.step.tag === "Literal" ? Number(s.step.value) : 1;
      const start = emitExpr(s.start, ctx, 0);
      // Lua's numeric `for` limit is INCLUSIVE. C's `i < n` is not, so the
      // bound has to come down by one (up by one when counting down) or the
      // loop runs one iteration too many.
      const limit = s.inclusive ? emitExpr(s.end, ctx, 0) : shiftBound(s.end, step > 0 ? -1 : 1, ctx);
      const parts = step === 1 ? [start, limit] : [start, limit, String(step)];
      out.push(indent + `for ${s.varName} = ${parts.join(", ")} do`);
      emitLoopBody(s.body, inner, out, ctx, dropReturn, undefined);
      out.push(indent + "end");
      break;
    }

    case "ForC": {
      // init + while + trailing update. Unlike a desugaring into Python's
      // `while`, `continue` stays correct here: the label goes BEFORE the
      // update, which is exactly where C resumes.
      if (s.init) emitStmt(s.init, indent, out, ctx, dropReturn);
      out.push(indent + `while ${s.cond ? emitExpr(s.cond, ctx, 0) : "true"} do`);
      emitLoopBody(s.body, inner, out, ctx, dropReturn, s.update);
      out.push(indent + "end");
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
      // Lua has no `continue`; the label is emitted by `emitLoopBody`.
      out.push(indent + "goto continue");
      break;

    case "RawStmt":
      out.push(indent + `-- TODO: ${s.text}`); // visibly flags what's unmodeled
      break;
  }
}

/**
 * A loop body, plus the `::continue::` label when something inside jumped to
 * it. An unused label is noise, so it is emitted on demand.
 *
 * Where it goes is a rule, not a preference. Lua refuses a `goto` that jumps
 * into the scope of a local, and exempts only a label standing at the END of
 * its block — which is why the plain case puts it last. A desugared `ForC`
 * cannot put it last, because `continue` must still reach the update; so the
 * body gets an inner `do`/`end` whose end the label can sit at, leaving the
 * update outside it. Without that, a body declaring a local after the
 * `continue` would not compile.
 */
function emitLoopBody(
  body: Stmt[],
  indent: string,
  out: string[],
  ctx: Ctx,
  dropReturn: boolean,
  update: Stmt | undefined,
): void {
  const needsLabel = containsContinue(body);

  if (needsLabel && update) {
    out.push(indent + "do");
    for (const st of body) emitStmt(st, indent + INDENT, out, ctx, dropReturn);
    out.push(indent + INDENT + "::continue::");
    out.push(indent + "end");
  } else {
    for (const st of body) emitStmt(st, indent, out, ctx, dropReturn);
    if (needsLabel) out.push(indent + "::continue::");
  }

  if (update) emitStmt(update, indent, out, ctx, dropReturn);
}

/* ----------------------------------------------------------- emit function -- */

/**
 * Deliberately a GLOBAL `function f()`, not `local function f()`. C lets a
 * function call one that is defined further down the file; a `local` is not in
 * scope until its declaration is reached, so forward calls would see nil.
 */
function emitFunction(fn: FunctionDecl, out: string[], ctx: Ctx, dropReturn: boolean): void {
  if (fn.isEntry) {
    // main(): Lua's entry point is the chunk itself, so the body flattens to
    // top level and its `return 0` goes away.
    for (const st of fn.body) emitStmt(st, "", out, ctx, true);
    return;
  }
  out.push(`function ${fn.name}(${fn.params.map((p) => p.name).join(", ")})`);
  for (const st of fn.body) emitStmt(st, INDENT, out, ctx, dropReturn);
  out.push("end");
}

/** Helpers that have no inline form. Emitted only when something used them. */
const PRELUDE: Record<"array" | "trunc", string[]> = {
  array: [
    "-- C's `int a[n]` leaves n slots readable; a bare {} would make a",
    "-- read-before-write an arithmetic error on nil. Filled 1..n, because",
    "-- this backend keeps Lua's 1-based convention at the subscript.",
    "local function c_array(n, value)",
    "  local t = {}",
    "  for i = 1, n do t[i] = value end",
    "  return t",
    "end",
  ],
  trunc: [
    "-- C's (int) cast truncates toward zero; math.floor rounds down, so they",
    "-- disagree on every negative value.",
    "local function c_trunc(x)",
    "  if x >= 0 then return math.floor(x) end",
    "  return -math.floor(-x)",
    "end",
  ],
};

/* ------------------------------------------------------------------ export -- */

export const luaBackend: Backend = {
  id: "lua",
  emit(ir: Module): EmitResult {
    const out: string[] = [];
    const diags: Diagnostic[] = [];
    const needs = new Set<"array" | "trunc">();

    const globals: TypeEnv = new Map();
    for (const top of ir.body) {
      if (top.tag === "GlobalVar") globals.set(top.name, top.type);
    }

    // A call to a function defined further down the file works because
    // `function f()` assigns a global before any later code runs — but main is
    // flattened in place, so it executes BEFORE those assignments happen.
    const entryAt = ir.body.findIndex((t) => t.tag === "FunctionDecl" && t.isEntry);
    if (entryAt >= 0 && ir.body.slice(entryAt + 1).some((t) => t.tag === "FunctionDecl")) {
      diags.push(
        warning("Lua backend: main is flattened in place and runs before functions declared after it are assigned."),
      );
    }

    let lastWasFunction = false;
    for (const top of ir.body) {
      const isFunction = top.tag === "FunctionDecl";
      if (out.length > 0 && (isFunction || lastWasFunction)) out.push("");

      if (top.tag === "FunctionDecl") {
        const scan: Scan = { env: new Map(globals), shadowed: new Set() };
        top.params.forEach((p: Param) => scan.env.set(p.name, p.type));
        collectTypes(top.body, scan);
        for (const name of scan.shadowed) {
          diags.push(
            warning(`Lua backend: the numeric 'for' variable '${name}' is loop-local, so its value after the loop is unchanged.`),
          );
        }
        emitFunction(top, out, { env: scan.env, diags, needs }, false);
      } else {
        const ctx: Ctx = { env: globals, diags, needs };
        out.push(`local ${top.name} = ${top.init ? emitExpr(top.init, ctx, 0) : defaultFor(top.type)}`);
      }
      lastWasFunction = isFunction;
    }

    const prelude: string[] = [];
    for (const key of ["array", "trunc"] as const) {
      if (needs.has(key)) prelude.push(...PRELUDE[key], "");
    }

    const code = [...prelude, ...out].join("\n").replace(/[ \t]+$/gm, "");
    return { code: (code.trim() ? code : "-- (nothing to translate)") + "\n", diagnostics: diags };
  },
};
