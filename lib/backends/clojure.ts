/*
 * CLOJURE BACKEND  —  IR Module  ─▶  Clojure source
 * =====================================================================
 * Clojure takes away the job every other backend spends most of its code on
 * and replaces it with two different ones.
 *
 * What it takes away: PRECEDENCE. The parentheses a backend normally has to
 * re-derive from its own operator table — the thing that makes `a | b == c`
 * come out as `a lor (b = c)` in OCaml and `a .|. (…)` in Haskell — is just
 * the tree, written down. `(bit-or a (if (== b c) 1 0))` is unambiguous
 * because an s-expression has nowhere to put ambiguity. So there is no
 * precedence table here, and the parenthesisation requirement is met by
 * construction. What replaces it is NESTING: every form has to close, and the
 * emitter has to produce the closing parens itself rather than rely on a
 * layout rule.
 *
 * What it gives back: LEXICAL SHADOWING, which does the hard part of the
 * functional translation for free. `let` bindings are sequential and may
 * rebind a name, so C's
 *
 *     sum = sum + i;  i = i + 1;
 *
 * is `(let [sum (+ sum i) i (+ i 1)] …)` — the second binding sees the new
 * `sum`, exactly as in C. The Haskell backend needs an SSA pass with fresh
 * names for this; here the reader does it. The same shadowing is why a `break`
 * deep inside nested `let`s and the loop's own exit can both be written as
 * plain `[i sum]` and each pick up the right bindings.
 *
 * Loops, in order of preference:
 *
 *   1. `doseq` / `reduce`. A `ForRange` with no accumulator is `(doseq [i
 *      (range …)] …)`; one that accumulates into a single name through a
 *      single assignment is `(reduce (fn [acc i] …) init (range …))`. This is
 *      what the IR keeps `ForRange` distinct from `ForC` for.
 *   2. `loop` / `recur` threading the assigned names, which `collectMutated`
 *      works out. `break` returns the accumulators, `continue` recurs with
 *      them. Because Clojure is untyped, a loop containing `return` can go
 *      further than the Haskell backend manages: the loop form simply becomes
 *      the block's value, returning either the early value or the result of
 *      whatever followed the loop, so `for (…) if (…) return i;  return -1;`
 *      needs no warning even when the loop also accumulates.
 *   3. Nothing needs strategy 3 for control flow. `warning(...)` is left for
 *      the things no target can do: malloc, a non-literal printf format.
 *
 * Three traps that change what a program computes:
 *
 *   - ZERO IS TRUTHY. `(if 0 a b)` takes the `a` branch, so C's `while (n)`
 *     must become `(while (not (zero? n)))` and not `(while n)`. This is the
 *     single easiest way to emit Clojure that runs and gives wrong answers.
 *   - `=` is not numeric equality: `(= 1 1.0)` is false. C's `==` on numbers
 *     becomes `==`, which compares across int and float the way C does.
 *   - `/` returns a RATIO — `(/ 7 2)` is 7/2, not 3. Integer division is
 *     `quot`, and C's truncating `%` is `rem`, not `mod`.
 *
 * Vectors are immutable, so `a[i] = v` is `(assoc a i v)` rebound through the
 * enclosing `let` or `loop` — which, unlike the Haskell list rewrite, is
 * actually cheap. A written-to global becomes an `atom`, the one place where
 * real mutable state is both available and the honest translation.
 */
import type { Backend, EmitResult } from "../core/pipeline";
import type { Expr, FunctionDecl, IRType, Module, Param, Stmt } from "../core/ir";
import { T } from "../core/ir";
import { warning, type Diagnostic } from "../core/diagnostics";

const INDENT = "  ";

/* ------------------------------------------------------------------ naming -- */

/**
 * Shadowing clojure.core in a LOCAL binding is ordinary Clojure, so locals are
 * left alone. A top-level `defn` of one of these prints a replace warning and
 * silently changes what every later call resolves to, so those get renamed.
 */
const CORE_NAMES = new Set([
  "count", "first", "rest", "next", "last", "map", "list", "name", "type",
  "val", "key", "get", "set", "max", "min", "int", "long", "double", "char",
  "str", "print", "printf", "println", "read", "sort", "find", "test", "take",
  "drop", "range", "reduce", "remove", "replace", "reverse", "empty", "seq",
  "apply", "cond", "when", "loop", "recur", "let", "fn", "def", "defn", "if",
  "do", "quote", "var", "new", "throw", "try", "catch", "finally", "nil",
  "true", "false", "concat", "filter", "merge", "vec", "vector", "assoc",
  "dissoc", "nth", "repeat", "format", "abs", "mod", "rem", "quot", "inc",
  "dec", "zero?", "pos?", "neg?", "not", "and", "or", "identity", "compare",
  "shuffle", "split", "number", "float", "boolean", "byte", "short", "bit-or",
]);

const topName = (name: string): string => (CORE_NAMES.has(name) ? `${name}*` : name);

/* ------------------------------------------------------------------- values -- */

function defaultFor(t: IRType): string {
  switch (t.tag) {
    case "Float":
    case "Double":
      return "0.0";
    case "Bool":
      return "false";
    case "Char":
      return "\\space";
    case "String":
      return '""';
    case "Array":
      return "[]";
    case "Void":
      return "nil";
    default:
      return "0";
  }
}

/* ---------------------------------------------------------- type inference -- */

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

const FLOAT_CALLS = new Set([
  "sqrt", "fabs", "pow", "sin", "cos", "tan", "exp", "log", "log10",
  "atan", "atan2", "floor", "ceil", "fmod",
]);

interface Ctx {
  env: TypeEnv;
  /** Declared return type per user function, so `if (f(x))` can be made a real test. */
  fnReturns: Map<string, IRType>;
  /** Globals the program writes to; these are atoms, read with `@`. */
  atoms: Set<string>;
  diags: Diagnostic[];
  loops: LoopFrame[];
  warnedTruthy: boolean;
}

function isFloaty(e: Expr, ctx: Ctx): boolean {
  switch (e.tag) {
    case "Literal":
      return e.kind === "float";
    case "Identifier": {
      const t = ctx.env.get(e.name);
      return t?.tag === "Float" || t?.tag === "Double";
    }
    case "Index": {
      const a = e.array.tag === "Identifier" ? ctx.env.get(e.array.name) : undefined;
      return a?.tag === "Array" && (a.element.tag === "Float" || a.element.tag === "Double");
    }
    case "Cast":
      return e.to.tag === "Float" || e.to.tag === "Double";
    case "Unary":
      return ["-", "+"].includes(e.op) && isFloaty(e.operand, ctx);
    case "Binary":
      return (
        ["+", "-", "*", "/", "%"].includes(e.op) &&
        (isFloaty(e.left, ctx) || isFloaty(e.right, ctx))
      );
    case "Call": {
      if (FLOAT_CALLS.has(e.callee)) return true;
      const r = ctx.fnReturns.get(e.callee);
      return r?.tag === "Float" || r?.tag === "Double";
    }
    case "Conditional":
      return isFloaty(e.then, ctx) || isFloaty(e.otherwise, ctx);
    default:
      return false;
  }
}

function isIntegral(e: Expr, ctx: Ctx): boolean {
  switch (e.tag) {
    case "Literal":
      return e.kind === "int" || e.kind === "char";
    case "Identifier": {
      const t = ctx.env.get(e.name);
      return t?.tag === "Int" || t?.tag === "Char";
    }
    case "Index": {
      const a = e.array.tag === "Identifier" ? ctx.env.get(e.array.name) : undefined;
      return a?.tag === "Array" && (a.element.tag === "Int" || a.element.tag === "Char");
    }
    case "Cast":
      return e.to.tag === "Int" || e.to.tag === "Char";
    case "Unary":
      return ["-", "+", "~"].includes(e.op) && isIntegral(e.operand, ctx);
    case "Binary":
      return (
        ["+", "-", "*", "/", "%", "&", "|", "^", "<<", ">>"].includes(e.op) &&
        isIntegral(e.left, ctx) &&
        isIntegral(e.right, ctx)
      );
    case "Call": {
      if (["abs", "strlen"].includes(e.callee)) return true;
      const r = ctx.fnReturns.get(e.callee);
      return r?.tag === "Int" || r?.tag === "Char";
    }
    default:
      return false;
  }
}

function isBoolish(e: Expr, ctx: Ctx): boolean {
  switch (e.tag) {
    case "Literal":
      return e.kind === "bool";
    case "Identifier":
      return ctx.env.get(e.name)?.tag === "Bool";
    case "Unary":
      return e.prefix && e.op === "!";
    case "Binary":
      return ["==", "!=", "<", "<=", ">", ">=", "&&", "||"].includes(e.op);
    case "Conditional":
      return isBoolish(e.then, ctx) && isBoolish(e.otherwise, ctx);
    case "Cast":
      return e.to.tag === "Bool";
    case "Call":
      return ctx.fnReturns.get(e.callee)?.tag === "Bool";
    default:
      return false;
  }
}

/* --------------------------------------------------------------- IR walking -- */

function walkExpr(e: Expr, visit: (e: Expr) => void): void {
  visit(e);
  switch (e.tag) {
    case "Binary":
      walkExpr(e.left, visit);
      walkExpr(e.right, visit);
      break;
    case "Unary":
      walkExpr(e.operand, visit);
      break;
    case "Cast":
      walkExpr(e.expr, visit);
      break;
    case "Index":
      walkExpr(e.array, visit);
      walkExpr(e.index, visit);
      break;
    case "Conditional":
      walkExpr(e.cond, visit);
      walkExpr(e.then, visit);
      walkExpr(e.otherwise, visit);
      break;
    case "Call":
      for (const a of e.args) walkExpr(a, visit);
      break;
    case "ArrayAlloc":
      if (e.size) walkExpr(e.size, visit);
      break;
    default:
      break;
  }
}

function walkExprs(stmts: Stmt[], visit: (e: Expr) => void): void {
  for (const s of stmts) {
    switch (s.tag) {
      case "VarDecl":
        if (s.init) walkExpr(s.init, visit);
        break;
      case "Assign":
        walkExpr(s.target, visit);
        walkExpr(s.value, visit);
        break;
      case "ExprStmt":
        walkExpr(s.expr, visit);
        break;
      case "If":
        walkExpr(s.cond, visit);
        walkExprs(s.then, visit);
        walkExprs(s.otherwise ?? [], visit);
        break;
      case "While":
      case "DoWhile":
        walkExpr(s.cond, visit);
        walkExprs(s.body, visit);
        break;
      case "ForRange":
        walkExpr(s.start, visit);
        walkExpr(s.end, visit);
        walkExpr(s.step, visit);
        walkExprs(s.body, visit);
        break;
      case "ForC":
        if (s.init) walkExprs([s.init], visit);
        if (s.cond) walkExpr(s.cond, visit);
        if (s.update) walkExprs([s.update], visit);
        walkExprs(s.body, visit);
        break;
      case "Return":
        if (s.value) walkExpr(s.value, visit);
        break;
      default:
        break;
    }
  }
}

/** `int a[]` arrives typed as plain `int`; the body's indexing knows better. */
function upgradeArrayParams(stmts: Stmt[], env: TypeEnv): void {
  const indexed = new Set<string>();
  walkExprs(stmts, (e) => {
    if (e.tag === "Index" && e.array.tag === "Identifier") indexed.add(e.array.name);
  });
  for (const name of indexed) {
    const t = env.get(name);
    if (t && t.tag !== "Array" && t.tag !== "Unknown") env.set(name, T.Array(t));
  }
}

const rootName = (e: Expr): string | null =>
  e.tag === "Identifier" ? e.name : e.tag === "Index" ? rootName(e.array) : null;

/** Names the block writes to. A vector write rebinds the whole vector. */
function collectMutated(stmts: Stmt[], out: Set<string>): void {
  for (const s of stmts) {
    switch (s.tag) {
      case "Assign": {
        const n = rootName(s.target);
        if (n) out.add(n);
        break;
      }
      case "ExprStmt":
        if (s.expr.tag === "Call" && s.expr.callee === "scanf") {
          for (const a of s.expr.args.slice(1)) {
            const n = rootName(a);
            if (n) out.add(n);
          }
        }
        break;
      case "If":
        collectMutated(s.then, out);
        if (s.otherwise) collectMutated(s.otherwise, out);
        break;
      case "While":
      case "DoWhile":
      case "ForRange":
        collectMutated(s.body, out);
        break;
      case "ForC":
        if (s.init) collectMutated([s.init], out);
        if (s.update) collectMutated([s.update], out);
        collectMutated(s.body, out);
        break;
      default:
        break;
    }
  }
}

function collectDeclared(stmts: Stmt[], out: Set<string>): void {
  for (const s of stmts) {
    switch (s.tag) {
      case "VarDecl":
        out.add(s.name);
        break;
      case "If":
        collectDeclared(s.then, out);
        collectDeclared(s.otherwise ?? [], out);
        break;
      case "While":
      case "DoWhile":
        collectDeclared(s.body, out);
        break;
      case "ForRange":
        out.add(s.varName);
        collectDeclared(s.body, out);
        break;
      case "ForC":
        if (s.init) collectDeclared([s.init], out);
        collectDeclared(s.body, out);
        break;
      default:
        break;
    }
  }
}

function freeNames(e: Expr, out: Set<string>): void {
  walkExpr(e, (x) => {
    if (x.tag === "Identifier") out.add(x.name);
  });
}

/** Jumps belonging to THIS loop — a nested loop owns its own. */
function hasJump(stmts: Stmt[], tag: "Break" | "Continue" | "Return"): boolean {
  return stmts.some((s) => {
    switch (s.tag) {
      case "Break":
      case "Continue":
      case "Return":
        return s.tag === tag;
      case "If":
        return hasJump(s.then, tag) || hasJump(s.otherwise ?? [], tag);
      default:
        return false;
    }
  });
}

type LoopStmt = Extract<Stmt, { tag: "While" | "DoWhile" | "ForRange" | "ForC" }>;

const isLoop = (s: Stmt): s is LoopStmt =>
  s.tag === "While" || s.tag === "DoWhile" || s.tag === "ForRange" || s.tag === "ForC";

/** Outer names a loop body writes to — its accumulators. */
function accumulatorsOf(body: Stmt[], ctx: Ctx): string[] {
  const mutated = new Set<string>();
  collectMutated(body, mutated);
  const inner = new Set<string>();
  collectDeclared(body, inner);
  // A global atom carries its own state; it is not threaded as a parameter.
  return [...mutated].filter((n) => !inner.has(n) && !ctx.atoms.has(n));
}

interface LoopFrame {
  recur: () => string;
  exit: () => string;
  ret: ((value: Expr | undefined) => string) | null;
}

function terminates(stmts: Stmt[], inLoop: boolean): boolean {
  const last = stmts[stmts.length - 1];
  if (!last) return false;
  if (last.tag === "Return") return true;
  if (inLoop && (last.tag === "Break" || last.tag === "Continue")) return true;
  if (last.tag === "If") {
    return terminates(last.then, inLoop) && !!last.otherwise && terminates(last.otherwise, inLoop);
  }
  return false;
}

/* -------------------------------------------------------------- expressions -- */

const BINARY_OP: Record<string, string> = {
  "+": "+", "-": "-", "*": "*",
  "<": "<", "<=": "<=", ">": ">", ">=": ">=",
  "&&": "and", "||": "or",
  "&": "bit-and", "|": "bit-or", "^": "bit-xor",
  "<<": "bit-shift-left", ">>": "bit-shift-right",
};

/** `(+ a b c)` reads better than `(+ (+ a b) c)`, and means the same. */
const VARIADIC = new Set(["+", "*", "and", "or", "bit-and", "bit-or", "bit-xor"]);

function emitExpr(e: Expr, ctx: Ctx): string {
  switch (e.tag) {
    case "Literal":
      switch (e.kind) {
        case "bool":
          return e.value === "true" ? "true" : "false";
        case "char":
          return `\\${e.value.slice(1, -1)}`;
        case "float":
          return /[.eE]/.test(e.value) ? e.value : `${e.value}.0`;
        default:
          return e.value;
      }

    case "Identifier":
      if (e.name === "NULL") return "nil";
      // A written-to global lives in an atom, so reading it is a deref.
      return ctx.atoms.has(e.name) ? `@${e.name}` : e.name;

    case "Binary":
      return emitBinary(e, ctx);

    case "Unary": {
      if (!e.prefix || e.op === "++" || e.op === "--") {
        ctx.diags.push(
          warning(`Clojure backend: '${e.op}' used as a value has no Clojure form — operand kept.`),
        );
        return emitExpr(e.operand, ctx);
      }
      if (e.op === "!") return `(not ${boolOperand(e.operand, ctx)})`;
      if (e.op === "~") return `(bit-not ${emitExpr(e.operand, ctx)})`;
      if (e.op === "+") return emitExpr(e.operand, ctx);
      if (e.operand.tag === "Literal" && (e.operand.kind === "int" || e.operand.kind === "float")) {
        return `-${emitExpr(e.operand, ctx)}`;
      }
      return `(- ${emitExpr(e.operand, ctx)})`;
    }

    case "Index":
      return `(nth ${emitExpr(e.array, ctx)} ${emitExpr(e.index, ctx)})`;

    case "Conditional":
      return `(if ${boolOperand(e.cond, ctx)} ${emitExpr(e.then, ctx)} ${emitExpr(e.otherwise, ctx)})`;

    case "ArrayAlloc":
      // A vector, not a seq: `nth` and `assoc` both want indexed access.
      return e.size ? `(vec (repeat ${emitExpr(e.size, ctx)} ${defaultFor(e.element)}))` : "[]";

    case "Cast":
      return emitCast(e, ctx);

    case "Call":
      return emitCallExpr(e, ctx);

    case "RawExpr":
      return e.text;
  }
}

function emitBinary(e: Expr & { tag: "Binary" }, ctx: Ctx): string {
  const floaty = isFloaty(e.left, ctx) || isFloaty(e.right, ctx);
  const numeric =
    isIntegral(e.left, ctx) || isFloaty(e.left, ctx) || isIntegral(e.right, ctx) || isFloaty(e.right, ctx);

  if (e.op === "==" || e.op === "!=") {
    // `=` is value equality and `(= 1 1.0)` is FALSE; `==` is numeric and
    // compares across int and float the way C does.
    const eq = numeric ? "==" : "=";
    if (e.op === "==") return `(${eq} ${emitExpr(e.left, ctx)} ${emitExpr(e.right, ctx)})`;
    return numeric
      ? `(not (== ${emitExpr(e.left, ctx)} ${emitExpr(e.right, ctx)}))`
      : `(not= ${emitExpr(e.left, ctx)} ${emitExpr(e.right, ctx)})`;
  }

  if (e.op === "/") {
    // `(/ 7 2)` is the ratio 7/2, not 3. Integer division is `quot`.
    if (floaty) return `(/ ${emitExpr(e.left, ctx)} ${emitExpr(e.right, ctx)})`;
    return `(quot ${emitExpr(e.left, ctx)} ${emitExpr(e.right, ctx)})`;
  }

  if (e.op === "%") {
    // C's `%` truncates, so `rem`, not `mod`: `(mod -7 2)` is 1, C gives -1.
    return `(rem ${emitExpr(e.left, ctx)} ${emitExpr(e.right, ctx)})`;
  }

  const op = BINARY_OP[e.op] ?? e.op;
  const isBool = op === "and" || op === "or";
  const side = (x: Expr) => (isBool ? boolOperand(x, ctx) : intOperand(x, ctx, op));

  if (VARIADIC.has(op)) {
    // Flatten a left-nested chain of the same operator into one form.
    const parts: string[] = [];
    const flatten = (x: Expr): void => {
      if (x.tag === "Binary" && (BINARY_OP[x.op] ?? x.op) === op && !["==", "!=", "/", "%"].includes(x.op)) {
        flatten(x.left);
        flatten(x.right);
        return;
      }
      parts.push(side(x));
    };
    flatten(e.left);
    flatten(e.right);
    return `(${op} ${parts.join(" ")})`;
  }

  return `(${op} ${side(e.left)} ${side(e.right)})`;
}

/** C's comparison yields 0/1; Clojure's yields a boolean, which is not a number. */
function intOperand(e: Expr, ctx: Ctx, op: string): string {
  const arithmetic = ["+", "-", "*", "bit-and", "bit-or", "bit-xor", "bit-shift-left", "bit-shift-right"];
  if (arithmetic.includes(op) && isBoolish(e, ctx)) {
    return `(if ${emitExpr(e, ctx)} 1 0)`;
  }
  return emitExpr(e, ctx);
}

/**
 * The trap that makes Clojure output run and give wrong answers: only `nil`
 * and `false` are falsey, so `(if 0 …)` takes the TRUE branch. Every C
 * condition that is a number has to be turned into a real test.
 */
function boolOperand(e: Expr, ctx: Ctx): string {
  if (isBoolish(e, ctx)) return emitExpr(e, ctx);
  if (isIntegral(e, ctx) || isFloaty(e, ctx)) return `(not (zero? ${emitExpr(e, ctx)}))`;
  if (!ctx.warnedTruthy) {
    ctx.warnedTruthy = true;
    ctx.diags.push(
      warning("Clojure backend: a condition of unknown type was emitted as-is — in Clojure 0 is truthy, so if it is a C integer the test is inverted."),
    );
  }
  return emitExpr(e, ctx);
}

function emitCast(e: Expr & { tag: "Cast" }, ctx: Ctx): string {
  switch (e.to.tag) {
    case "Int":
      // `long` truncates toward zero, as C's cast does; `int` would too but
      // `long` matches Clojure's default integer width.
      return isFloaty(e.expr, ctx) ? `(long ${emitExpr(e.expr, ctx)})` : emitExpr(e.expr, ctx);
    case "Float":
    case "Double":
      return isIntegral(e.expr, ctx) ? `(double ${emitExpr(e.expr, ctx)})` : emitExpr(e.expr, ctx);
    case "Char":
      return `(char ${emitExpr(e.expr, ctx)})`;
    case "Bool":
      return `(not (zero? ${emitExpr(e.expr, ctx)}))`;
    default:
      return emitExpr(e.expr, ctx);
  }
}

/* ------------------------------------------------------------ format strings -- */

interface FmtPiece {
  text?: string;
  spec?: string;
  conv?: string;
}

/**
 * Clojure's `printf` / `format` are Java's, which share C's `%d` / `%s` / `%f`
 * but reject a length modifier and have no `%u`.
 */
function parseFormat(fmt: string): FmtPiece[] {
  const inner = fmt.slice(1, -1);
  const pieces: FmtPiece[] = [];
  let text = "";
  const flush = () => {
    if (text) pieces.push({ text });
    text = "";
  };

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
      text += "%%";
      i++;
      continue;
    }
    let j = i + 1;
    let spec = "%";
    while (j < inner.length && /[-+ 0#]/.test(inner[j])) spec += inner[j++];
    while (j < inner.length && /[0-9]/.test(inner[j])) spec += inner[j++];
    if (inner[j] === ".") {
      spec += inner[j++];
      while (j < inner.length && /[0-9]/.test(inner[j])) spec += inner[j++];
    }
    while (j < inner.length && /[hlLqjzt]/.test(inner[j])) j++;
    let conv = inner[j] ?? "d";
    if (conv === "u" || conv === "i") conv = "d";
    flush();
    pieces.push({ spec: spec + conv, conv });
    i = j;
  }
  flush();
  return pieces;
}

const hasConversion = (p: FmtPiece[]) => p.some((x) => x.conv !== undefined);
const rebuildFormat = (p: FmtPiece[]) => p.map((x) => x.text ?? x.spec ?? "").join("");

/** Java's `%d` throws on a Double and `%f` on a Long, where C just promotes. */
function printfArg(conv: string, arg: Expr, ctx: Ctx): string {
  if (/[feEgG]/.test(conv)) {
    return isIntegral(arg, ctx) ? `(double ${emitExpr(arg, ctx)})` : emitExpr(arg, ctx);
  }
  if (/[dxXo]/.test(conv)) {
    if (isBoolish(arg, ctx)) return `(if ${emitExpr(arg, ctx)} 1 0)`;
    if (isFloaty(arg, ctx)) return `(long ${emitExpr(arg, ctx)})`;
  }
  return emitExpr(arg, ctx);
}

function emitPrintf(e: Expr & { tag: "Call" }, fmt: string, ctx: Ctx): string {
  const pieces = parseFormat(fmt);
  const rebuilt = rebuildFormat(pieces);

  if (!hasConversion(pieces)) {
    if (rebuilt.endsWith("\\n")) return `(println "${rebuilt.slice(0, -2)}")`;
    return `(print "${rebuilt}")`;
  }

  const convs = pieces.filter((p) => p.conv !== undefined);
  const args = e.args.slice(1);
  if (args.length < convs.length) {
    ctx.diags.push(
      warning(`Clojure backend: printf format wants ${convs.length} argument(s) but got ${args.length}.`),
    );
  }
  const rendered = args.map((a, k) => printfArg(convs[k]?.conv ?? "d", a, ctx));
  return `(printf "${rebuilt}"${rendered.map((r) => " " + r).join("")})`;
}

function emitCallExpr(e: Expr & { tag: "Call" }, ctx: Ctx): string {
  const arg = (k: number) => (e.args[k] ? emitExpr(e.args[k], ctx) : "nil");
  const fmt = e.args[0]?.tag === "Literal" && e.args[0].kind === "string" ? e.args[0].value : null;
  const dbl = (k: number) =>
    e.args[k] ? (isIntegral(e.args[k], ctx) ? `(double ${emitExpr(e.args[k], ctx)})` : emitExpr(e.args[k], ctx)) : "0.0";

  switch (e.callee) {
    case "puts":
      return `(println ${arg(0)})`;
    case "printf":
      if (fmt) return emitPrintf(e, fmt, ctx);
      ctx.diags.push(
        warning("Clojure backend: printf with a non-literal format was emitted as `print` — the conversions could not be checked."),
      );
      return `(print ${arg(0)})`;
    case "strlen":
      return `(count ${arg(0)})`;
    case "abs":
    case "fabs":
      return `(Math/abs ${arg(0)})`;
    case "sqrt":
      return `(Math/sqrt ${dbl(0)})`;
    case "pow":
      return `(Math/pow ${dbl(0)} ${dbl(1)})`;
    case "malloc":
    case "calloc":
    case "free":
      ctx.diags.push(warning(`Clojure backend: '${e.callee}' dropped — Clojure is garbage collected.`));
      return "nil";
    default:
      return e.args.length === 0
        ? `(${topName(e.callee)})`
        : `(${topName(e.callee)} ${e.args.map((_, k) => arg(k)).join(" ")})`;
  }
}

/* ------------------------------------------------------------------- forms -- */

/** `(head\n  sub\n  sub)` — the emitter owns the closing paren. */
function block(indent: string, head: string, forms: string[]): string {
  if (forms.length === 0) return `${indent}(${head})`;
  return `${indent}(${head}\n${forms.join("\n")})`;
}

/**
 * `(let [a 1\n      b 2]\n  body)`, with the binding vector aligned under `[`
 * the way every Clojure formatter does it.
 */
function letForm(indent: string, keyword: string, binds: string[], body: string[]): string {
  const pad = " ".repeat(indent.length + keyword.length + 3);
  const vector = binds.map((b, i) => (i === 0 ? b : pad + b)).join("\n");
  return `${indent}(${keyword} [${vector}]\n${body.join("\n")})`;
}

/**
 * `(let [[a b]\n      <form>]\n  body)` — a binding whose value is itself a
 * multi-line form. The form has to be BUILT at the column it will sit at, not
 * built elsewhere and re-indented, or its own nesting stops lining up.
 */
function letBound(indent: string, pattern: string, build: (ind: string) => string, body: string[]): string {
  const pad = " ".repeat(indent.length + 6); // past `(let [`
  return `${indent}(let [${pattern}\n${build(pad)}]\n${body.join("\n")})`;
}

const vectorOf = (names: string[]): string =>
  names.length === 1 ? names[0] : `[${names.join(" ")}]`;

/* ---------------------------------------------------------------- statements -- */

/** `(range …)` for a ForRange, collapsing the common shapes. */
function rangeForm(s: Stmt & { tag: "ForRange" }, ctx: Ctx): string {
  const step = s.step.tag === "Literal" ? Number(s.step.value) : 1;
  const start = emitExpr(s.start, ctx);
  const end = s.inclusive ? shiftBound(s.end, step > 0 ? 1 : -1, ctx) : emitExpr(s.end, ctx);
  if (step === 1) return start === "0" ? `(range ${end})` : `(range ${start} ${end})`;
  return `(range ${start} ${end} ${step})`;
}

function shiftBound(end: Expr, by: number, ctx: Ctx): string {
  if (end.tag === "Literal" && end.kind === "int" && /^-?\d+$/.test(end.value)) {
    return String(Number(end.value) + by);
  }
  const text = emitExpr(end, ctx);
  return by > 0 ? `(+ ${text} ${by})` : `(- ${text} ${Math.abs(by)})`;
}

/**
 * `(read)` takes one whitespace-delimited form from `*in*`, which is what
 * scanf does — so a scanf target can be a real `let` binding rather than a
 * dropped read. `%s` wants a whole line instead.
 */
function scanfPairs(s: Stmt, ctx: Ctx): string[] | null {
  if (s.tag !== "ExprStmt" || s.expr.tag !== "Call" || s.expr.callee !== "scanf") return null;
  const first = s.expr.args[0];
  if (first?.tag !== "Literal" || first.kind !== "string" || s.expr.args.length < 2) return null;

  const convs = parseFormat(first.value).filter((x) => x.conv !== undefined);
  const pairs: string[] = [];
  s.expr.args.slice(1).forEach((a, k) => {
    const base = rootName(a);
    if (!base || a.tag !== "Identifier" || ctx.atoms.has(base)) {
      ctx.diags.push(
        warning("Clojure backend: scanf target is not a local binding — the read was dropped."),
      );
      return;
    }
    const conv = convs[k]?.conv ?? "d";
    pairs.push(`${base} ${/[s]/.test(conv) ? "(read-line)" : "(read)"}`);
  });
  return pairs.length > 0 ? pairs : null;
}

/** The right-hand side of one `let` binding pair, as `name value`. */
function bindingPair(s: Stmt, ctx: Ctx): string | null {
  if (s.tag === "VarDecl") {
    if (s.type.tag === "Array" && s.init && s.init.tag !== "ArrayAlloc") {
      ctx.diags.push(
        warning(`Clojure backend: array initializer for '${s.name}' was not understood by the C frontend.`),
      );
    }
    return `${s.name} ${s.init ? emitExpr(s.init, ctx) : defaultFor(s.type)}`;
  }

  if (s.tag !== "Assign") return null;
  const compound = s.op !== "=" ? s.op.slice(0, -1) : null;
  const valueExpr: Expr = compound
    ? { tag: "Binary", op: compound, left: s.target, right: s.value }
    : s.value;

  if (s.target.tag === "Identifier") {
    // Sequential `let` bindings may rebind a name, and the next binding sees
    // the new value — which is exactly C's assignment semantics.
    if (ctx.atoms.has(s.target.name)) return null; // an atom is a statement, not a binding
    return `${s.target.name} ${emitExpr(valueExpr, ctx)}`;
  }

  if (s.target.tag === "Index" && s.target.array.tag === "Identifier") {
    const base = rootName(s.target)!;
    if (ctx.atoms.has(base)) return null;
    return `${base} (assoc ${emitExpr(s.target.array, ctx)} ${emitExpr(s.target.index, ctx)} ${emitExpr(valueExpr, ctx)})`;
  }
  return null;
}

const bindingPairs = (s: Stmt, ctx: Ctx): string[] | null => {
  const scan = scanfPairs(s, ctx);
  if (scan) return scan;
  const one = bindingPair(s, ctx);
  return one ? [one] : null;
};

/**
 * Whether a statement WOULD become a binding, decided structurally. It has to
 * be answerable without emitting anything: the emitters push diagnostics, so a
 * probe that built the form would report `malloc` twice.
 */
function isBinding(s: Stmt, ctx: Ctx): boolean {
  if (s.tag === "VarDecl") return true;

  if (s.tag === "ExprStmt" && s.expr.tag === "Call" && s.expr.callee === "scanf") {
    const first = s.expr.args[0];
    if (first?.tag !== "Literal" || first.kind !== "string" || s.expr.args.length < 2) return false;
    return s.expr.args
      .slice(1)
      .some((a) => a.tag === "Identifier" && !ctx.atoms.has(a.name));
  }

  if (s.tag !== "Assign") return false;
  if (s.target.tag === "Identifier") return !ctx.atoms.has(s.target.name);
  if (s.target.tag === "Index" && s.target.array.tag === "Identifier") {
    const base = rootName(s.target);
    return !!base && !ctx.atoms.has(base);
  }
  return false;
}

/** A statement that only sequences — it neither binds nor leaves the block. */
function isSequential(s: Stmt, ctx: Ctx): boolean {
  if (isBinding(s, ctx)) return false;
  if (s.tag === "VarDecl" || s.tag === "Return" || s.tag === "Break" || s.tag === "Continue") return false;
  if (s.tag === "If") {
    if (terminates(s.then, ctx.loops.length > 0)) return false;
    if (accumulatorsOf([s], ctx).length > 0) return false;
  }
  if (isLoop(s)) {
    if (hasJump(s.body, "Return")) return false;
    if (accumulatorsOf(s.body, ctx).length > 0) return false;
  }
  return true;
}

type Tail = ((indent: string) => string) | null;

/**
 * A block, as ONE Clojure form. `tail` is what a fall-through off the end
 * does — the recursive call for a loop body, the accumulator vector for a
 * branch of an assigning `if`, nothing for a function body.
 */
function emitBlock(stmts: Stmt[], indent: string, ctx: Ctx, result: IRType, tail: Tail): string {
  if (stmts.length === 0) {
    if (tail) return tail(indent);
    return indent + (result.tag === "Void" ? "nil" : defaultFor(result));
  }

  const head = stmts[0];
  const rest = stmts.slice(1);
  const inLoop = ctx.loops.length > 0;

  // A `ForC`'s init has to scope the loop.
  if (head.tag === "ForC" && head.init) {
    return emitBlock([head.init, { ...head, init: undefined }, ...rest], indent, ctx, result, tail);
  }

  // A run of declarations and assignments becomes one `let`.
  if (isBinding(head, ctx)) {
    const binds: string[] = [];
    let k = 0;
    while (k < stmts.length) {
      const pairs = bindingPairs(stmts[k], ctx);
      if (!pairs) break;
      binds.push(...pairs);
      k++;
    }
    const body = emitBlock(stmts.slice(k), indent + INDENT, ctx, result, tail);
    return letForm(indent, "let", binds, [body]);
  }

  if (head.tag === "Return") {
    const frame = ctx.loops[ctx.loops.length - 1];
    if (frame?.ret) return `${indent}${frame.ret(head.value)}`;
    if (frame) {
      ctx.diags.push(
        warning("Clojure backend: `return` from inside this loop could not be expressed and was dropped."),
      );
      return `${indent}${frame.recur()}`;
    }
    if (rest.length > 0) {
      ctx.diags.push(warning("Clojure backend: statements after `return` are unreachable and were dropped."));
    }
    return indent + (head.value ? emitExpr(head.value, ctx) : "nil");
  }

  if (head.tag === "Break") {
    const frame = ctx.loops[ctx.loops.length - 1];
    if (frame) return `${indent}${frame.exit()}`;
    ctx.diags.push(warning("Clojure backend: `break` outside a loop was dropped."));
    return emitBlock(rest, indent, ctx, result, tail);
  }

  if (head.tag === "Continue") {
    const frame = ctx.loops[ctx.loops.length - 1];
    if (frame) return `${indent}${frame.recur()}`;
    ctx.diags.push(warning("Clojure backend: `continue` outside a loop was dropped."));
    return emitBlock(rest, indent, ctx, result, tail);
  }

  // C's early exit: `if (c) return x;  <rest>` is `(if c x <rest>)`.
  if (head.tag === "If" && terminates(head.then, inLoop)) {
    return emitCondChain(head, rest, indent, ctx, result, tail);
  }

  // An `if` whose branches assign must hand the new values out of the form.
  if (head.tag === "If" && accumulatorsOf([head], ctx).length > 0) {
    return emitIfMerge(head, rest, indent, ctx, result, tail);
  }

  // A loop whose accumulators are read afterwards, or that returns early.
  if (isLoop(head) && !isSequential(head, ctx)) {
    return emitLoopBinding(head, rest, indent, ctx, result, tail);
  }

  // Everything else: a run of plain statements, wrapped in `do` if there is
  // more than one form. Counted first so the indentation is right either way.
  let k = 0;
  while (k < stmts.length && isSequential(stmts[k], ctx)) k++;
  const tailStmts = stmts.slice(k);
  const needTail = tailStmts.length > 0 || result.tag !== "Void" || tail !== null;
  const count = k + (needTail ? 1 : 0);
  const inner = count > 1 ? indent + INDENT : indent;

  const forms = stmts.slice(0, k).map((s) => emitStmt(s, inner, ctx));
  if (needTail) forms.push(emitBlock(tailStmts, inner, ctx, result, tail));
  return count > 1 ? `${indent}(do\n${forms.join("\n")})` : forms[0];
}

/**
 * `if`/`else if`/`else` where every branch leaves. Clojure's `if` takes no
 * `elif`, so a chain nests — but `cond` reads far better for one, and that is
 * what a Clojure programmer would write.
 */
function emitCondChain(
  head: Stmt & { tag: "If" },
  rest: Stmt[],
  indent: string,
  ctx: Ctx,
  result: IRType,
  tail: Tail,
): string {
  const inLoop = ctx.loops.length > 0;
  const clauses: Array<[string, Stmt[]]> = [[boolOperand(head.cond, ctx), head.then]];
  let remaining: Stmt[] = [...(head.otherwise ?? []), ...rest];

  while (remaining.length === 1 && remaining[0].tag === "If" && terminates(remaining[0].then, inLoop)) {
    const chained = remaining[0];
    clauses.push([boolOperand(chained.cond, ctx), chained.then]);
    remaining = [...(chained.otherwise ?? [])];
  }

  if (clauses.length === 1) {
    const inner = indent + INDENT;
    return block(indent, "if " + clauses[0][0], [
      emitBlock(clauses[0][1], inner, ctx, result, tail),
      emitBlock(remaining, inner, ctx, result, tail),
    ]);
  }

  const inner = indent + INDENT;
  const forms: string[] = [];
  const clause = (test: string, body: Stmt[]) => {
    const text = emitBlock(body, inner + INDENT, ctx, result, tail);
    // A one-line result sits beside its test, the way `cond` is always written.
    if (!text.includes("\n")) forms.push(`${inner}${test} ${text.trim()}`);
    else forms.push(`${inner}${test}`, text);
  };
  for (const [cond, body] of clauses) clause(cond, body);
  clause(":else", remaining);
  return `${indent}(cond\n${forms.join("\n")})`;
}

function emitIfMerge(
  head: Stmt & { tag: "If" },
  rest: Stmt[],
  indent: string,
  ctx: Ctx,
  result: IRType,
  tail: Tail,
): string {
  const live = accumulatorsOf([head], ctx);
  const inner = indent + INDENT;
  const yieldValues: Tail = (ind) => `${ind}${vectorOf(live)}`;
  const cond = boolOperand(head.cond, ctx);

  return letBound(
    indent,
    vectorOf(live),
    (pad) =>
      block(pad, `if ${cond}`, [
        emitBlock(head.then, pad + INDENT, ctx, T.Void, yieldValues),
        emitBlock(head.otherwise ?? [], pad + INDENT, ctx, T.Void, yieldValues),
      ]),
    [emitBlock(rest, inner, ctx, result, tail)],
  );
}

/* -------------------------------------------------------------------- loops -- */

/**
 * STRATEGY 1 — `reduce`. A `ForRange` whose body is one assignment into one
 * outer name is a fold over the range.
 */
function tryReduce(s: Stmt & { tag: "ForRange" }, ctx: Ctx): { target: string; text: string } | null {
  if (s.body.length !== 1) return null;
  const only = s.body[0];
  if (only.tag !== "Assign" || only.target.tag !== "Identifier") return null;
  if (hasJump(s.body, "Break") || hasJump(s.body, "Continue") || hasJump(s.body, "Return")) return null;

  const target = only.target.name;
  if (ctx.atoms.has(target)) return null;
  const accs = accumulatorsOf(s.body, ctx);
  if (accs.length !== 1 || accs[0] !== target) return null;

  // `(range …)` is built up front; C re-tests `i < end` every iteration, so a
  // body that moves `end` would get a different trip count.
  const endNames = new Set<string>();
  freeNames(s.end, endNames);
  if (endNames.has(target)) return null;

  const compound = only.op !== "=" ? only.op.slice(0, -1) : null;
  const valueExpr: Expr = compound
    ? { tag: "Binary", op: compound, left: only.target, right: only.value }
    : only.value;

  return {
    target,
    text: `(reduce (fn [${target} ${s.varName}] ${emitExpr(valueExpr, ctx)}) ${emitExpr(only.target, ctx)} ${rangeForm(s, ctx)})`,
  };
}

/** A loop with nothing to hand back: `doseq`, or a bare `loop` for its effects. */
function emitStmtLoop(s: LoopStmt, indent: string, ctx: Ctx): string {
  if (s.tag === "ForRange" && !hasJump(s.body, "Break") && !hasJump(s.body, "Continue")) {
    const inner = indent + INDENT;
    return letForm(indent, "doseq", [`${s.varName} ${rangeForm(s, ctx)}`], [
      emitBlock(s.body, inner, ctx, T.Void, null),
    ]);
  }
  return loopForm(s, [], indent, ctx, T.Void, null, null);
}

/** A loop whose accumulators are read afterwards, or that returns early. */
function emitLoopBinding(
  s: LoopStmt,
  rest: Stmt[],
  indent: string,
  ctx: Ctx,
  result: IRType,
  tail: Tail,
): string {
  const accs = accumulatorsOf(s.body, ctx);

  // STRATEGY 1 — a fold.
  if (s.tag === "ForRange" && !hasJump(s.body, "Return")) {
    const fold = tryReduce(s, ctx);
    if (fold) {
      const body = emitBlock(rest, indent + INDENT, ctx, result, tail);
      return letForm(indent, "let", [`${fold.target} ${fold.text}`], [body]);
    }
  }

  // The loop returns early, so the loop form IS this block's value: an early
  // `return` yields its own value and leaving the loop runs whatever followed
  // it. Clojure being untyped is what makes this work — the same shape in
  // Haskell needs `go`'s result type to agree, which it cannot when the loop
  // also threads accumulators.
  if (hasJump(s.body, "Return")) {
    return loopForm(s, accs, indent, ctx, result, tail, rest);
  }

  const counter = s.tag === "ForRange" ? s.varName : null;
  const params = counter && !accs.includes(counter) ? [counter, ...accs] : accs;
  if (rest.length === 0 && result.tag === "Void" && tail === null) {
    return loopForm(s, accs, indent, ctx, T.Void, null, null);
  }
  const body = emitBlock(rest, indent + INDENT, ctx, result, tail);
  return letBound(
    indent,
    vectorOf(params),
    (pad) => loopForm(s, accs, pad, ctx, T.Void, null, null),
    [body],
  );
}

/**
 * STRATEGY 2 — `loop`/`recur`. The bindings are the counter plus every name
 * the body assigns to; `recur` is the next iteration and the else branch is
 * the way out. No renaming is needed anywhere: Clojure's `let` shadows, so a
 * `break` inside nested bindings and the loop's own exit can both be written
 * as the same names and each resolves correctly.
 *
 * `after` non-null means the loop returns early and the statements following
 * it are the loop's exit value, evaluated with the accumulators still in scope.
 */
function loopForm(
  s: LoopStmt,
  accs: string[],
  indent: string,
  ctx: Ctx,
  result: IRType,
  tail: Tail,
  after: Stmt[] | null,
): string {
  const step = s.tag === "ForRange" && s.step.tag === "Literal" ? Number(s.step.value) : 1;
  const counter = s.tag === "ForRange" ? s.varName : null;
  const params = counter && !accs.includes(counter) ? [counter, ...accs] : accs;

  if (s.tag === "ForC" && s.update && hasJump(s.body, "Continue")) {
    ctx.diags.push(
      warning("Clojure backend: `continue` in this for-loop skips the update — the loop may not terminate."),
    );
  }

  const binds = params.map((n) => {
    if (n === counter && s.tag === "ForRange") return `${n} ${emitExpr(s.start, ctx)}`;
    return `${n} ${emitExpr({ tag: "Identifier", name: n }, ctx)}`;
  });

  const advance = () =>
    params
      .map((n) => {
        if (n !== counter) return n;
        if (step === 1) return `(inc ${n})`;
        if (step === -1) return `(dec ${n})`;
        return step > 0 ? `(+ ${n} ${step})` : `(- ${n} ${Math.abs(step)})`;
      })
      .join(" ");

  const inner = indent + INDENT;
  // The exit value: the statements after the loop when it returns early,
  // otherwise the accumulators for whoever binds them.
  const exitAt = (ind: string): string =>
    after !== null ? emitBlock(after, ind, ctx, result, tail) : `${ind}${vectorOf(params)}`;

  ctx.loops.push({
    recur: () => (params.length === 0 ? "(recur)" : `(recur ${advance()})`),
    exit: () => exitAt("").trim(),
    ret: after !== null ? (value) => (value ? emitExpr(value, ctx) : "nil") : null,
  });

  const recurTail: Tail = (ind) =>
    `${ind}${params.length === 0 ? "(recur)" : `(recur ${advance()})`}`;

  let body: string[];
  if (s.tag === "DoWhile") {
    // The body runs before the test, so the decision comes after it.
    const test = boolOperand(s.cond, ctx);
    body = [
      emitBlock(s.body, inner, ctx, T.Void, (ind) =>
        block(ind, `if ${test}`, [recurTail(ind + INDENT)!, exitAt(ind + INDENT)]),
      ),
    ];
  } else {
    const test =
      s.tag === "ForRange"
        ? rangeTest(s, counter!, step, ctx)
        : s.tag === "While"
          ? boolOperand(s.cond, ctx)
          : s.tag === "ForC" && s.cond
            ? boolOperand(s.cond, ctx)
            : "true";
    const stmts = s.tag === "ForC" && s.update ? [...s.body, s.update] : s.body;
    body = [
      block(inner, `if ${test}`, [
        emitBlock(stmts, inner + INDENT, ctx, T.Void, recurTail),
        exitAt(inner + INDENT),
      ]),
    ];
  }

  ctx.loops.pop();
  return letForm(indent, "loop", binds.length ? binds : [], body);
}

function rangeTest(s: Stmt & { tag: "ForRange" }, counter: string, step: number, ctx: Ctx): string {
  const cmp = step > 0 ? (s.inclusive ? "<=" : "<") : s.inclusive ? ">=" : ">";
  return `(${cmp} ${counter} ${emitExpr(s.end, ctx)})`;
}

/* --------------------------------------------------------- single statement -- */

function emitStmt(s: Stmt, indent: string, ctx: Ctx): string {
  switch (s.tag) {
    case "VarDecl":
      return `${indent}${emitExpr(s.init ?? { tag: "RawExpr", text: defaultFor(s.type) }, ctx)}`;

    case "Assign":
      return emitAtomAssign(s, indent, ctx);

    case "ExprStmt":
      return emitCallStmt(s.expr, indent, ctx);

    case "If": {
      const inner = indent + INDENT;
      if (!s.otherwise || s.otherwise.length === 0) {
        return block(indent, `when ${boolOperand(s.cond, ctx)}`, [
          emitBlock(s.then, inner, ctx, T.Void, null),
        ]);
      }
      return block(indent, `if ${boolOperand(s.cond, ctx)}`, [
        emitBlock(s.then, inner, ctx, T.Void, null),
        emitBlock(s.otherwise, inner, ctx, T.Void, null),
      ]);
    }

    case "While":
    case "DoWhile":
    case "ForRange":
    case "ForC":
      return emitStmtLoop(s, indent, ctx);

    case "Return":
    case "Break":
    case "Continue":
      // Handled by emitBlock, which knows what follows.
      return `${indent}nil`;

    case "RawStmt":
      return `${indent}nil ; TODO: ${s.text}`;
  }
}

/** The only real mutable state here: a global the program writes to. */
function emitAtomAssign(s: Stmt & { tag: "Assign" }, indent: string, ctx: Ctx): string {
  const base = rootName(s.target);
  if (!base || !ctx.atoms.has(base)) {
    ctx.diags.push(warning("Clojure backend: assignment to a non-assignable target was dropped."));
    return `${indent}nil`;
  }
  if (s.target.tag === "Index") {
    const idx = emitExpr(s.target.index, ctx);
    const value = s.op === "=" ? emitExpr(s.value, ctx) : null;
    if (!value) {
      const op: Expr = { tag: "Binary", op: s.op.slice(0, -1), left: s.target, right: s.value };
      return `${indent}(swap! ${base} assoc ${idx} ${emitExpr(op, ctx)})`;
    }
    return `${indent}(swap! ${base} assoc ${idx} ${value})`;
  }
  if (s.op === "=") return `${indent}(reset! ${base} ${emitExpr(s.value, ctx)})`;
  const op: Expr = { tag: "Binary", op: s.op.slice(0, -1), left: s.target, right: s.value };
  return `${indent}(reset! ${base} ${emitExpr(op, ctx)})`;
}

function emitCallStmt(e: Expr, indent: string, ctx: Ctx): string {
  if (e.tag !== "Call") return `${indent}${emitExpr(e, ctx)}`;
  const fmt = e.args[0]?.tag === "Literal" && e.args[0].kind === "string" ? e.args[0].value : null;

  if (e.callee === "scanf" && fmt && e.args.length > 1) {
    // Reached only when no target could be bound; `scanfPairs` handles the rest.
    return `${indent}(read)`;
  }
  return `${indent}${emitCallExpr(e, ctx)}`;
}

/* ----------------------------------------------------------- emit function -- */

function emitFunction(fn: FunctionDecl, out: string[], ctx: Ctx): void {
  const name = fn.isEntry ? "-main" : topName(fn.name);
  const params = fn.isEntry ? "[& _args]" : `[${fn.params.map((p: Param) => p.name).join(" ")}]`;
  const result = fn.isEntry ? T.Void : fn.returnType;
  const body = emitBlock(stripTrailingReturn(fn.body, !!fn.isEntry), INDENT, ctx, result, null);
  out.push(`(defn ${name} ${params}\n${body})`);
  out.push("");
}

/** main()'s `return 0` has nowhere to go. */
function stripTrailingReturn(stmts: Stmt[], isEntry: boolean): Stmt[] {
  if (!isEntry) return stmts;
  const copy = [...stmts];
  while (copy.length > 0 && copy[copy.length - 1].tag === "Return") copy.pop();
  return copy;
}

/* ------------------------------------------------------------------- export -- */

export const clojureBackend: Backend = {
  id: "clojure",
  emit(ir: Module): EmitResult {
    const diags: Diagnostic[] = [];
    const out: string[] = [];

    const globalTypes: TypeEnv = new Map();
    const fnReturns = new Map<string, IRType>();
    for (const top of ir.body) {
      if (top.tag === "GlobalVar") globalTypes.set(top.name, top.type);
      else fnReturns.set(top.name, top.returnType);
    }

    // A global the program writes to becomes an atom — the one place Clojure
    // offers real mutable state, and the honest translation for one.
    const written = new Set<string>();
    for (const top of ir.body) {
      if (top.tag === "FunctionDecl") collectMutated(top.body, written);
    }
    const atoms = new Set([...written].filter((n) => globalTypes.has(n)));

    for (const top of ir.body) {
      if (top.tag === "GlobalVar") {
        const ctx: Ctx = {
          env: globalTypes,
          fnReturns,
          atoms: new Set(),
          diags,
          loops: [],
          warnedTruthy: false,
        };
        const init = top.init ? emitExpr(top.init, ctx) : defaultFor(top.type);
        out.push(atoms.has(top.name) ? `(def ${top.name} (atom ${init}))` : `(def ${top.name} ${init})`);
        out.push("");
        continue;
      }

      const env: TypeEnv = new Map(globalTypes);
      top.params.forEach((p) => env.set(p.name, p.type));
      collectTypes(top.body, env);
      upgradeArrayParams(top.body, env);

      emitFunction(top, out, {
        env,
        fnReturns,
        atoms,
        diags,
        loops: [],
        warnedTruthy: false,
      });
    }

    const code = out.join("\n").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n");
    return {
      code: (code.trim() ? code.trim() : "; (nothing to translate)") + "\n",
      diagnostics: diags,
    };
  },
};
