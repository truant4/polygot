/*
 * OCAML BACKEND  —  IR Module  ─▶  OCaml source
 * =====================================================================
 * OCaml is in the "functional" bucket of the language catalog, but it is the
 * only one of the three functional targets with a full imperative escape
 * hatch, and that single fact decides the whole shape of this file.
 *
 * The IR is imperative: `Assign`, `While`, `Break`, `Continue`. Haskell and
 * Clojure have to *re-derive* intent from that — a `While` becomes a
 * tail-recursive helper threading the mutated names as accumulators, and a
 * `Break` in the middle of a body has no form at all. OCaml does not need any
 * of that: it has `ref` / `:=` / `!`, real `for` and `while`, and locally
 * declared exceptions. So the deliberate choice here is to *stay imperative*:
 *
 *   - a local that is ever assigned becomes a `ref` cell, read back as `!x`
 *   - `ForRange` becomes a real `for … to/downto … do … done`
 *   - `Break` / `Continue` become `let exception … in try … with …`
 *
 * That last one is why this backend has no "cannot represent" case for jumps:
 * an exception caught immediately outside the loop IS a `break`, and one
 * caught immediately inside the body IS a `continue`, including inside a
 * desugared `ForC` where the update still has to run. A fold would look more
 * functional and would be wrong more often; `for` + `ref` is what an OCaml
 * programmer actually writes for a counting loop with an accumulator, so it is
 * both the correct and the idiomatic answer. The functional machinery that
 * Haskell and Clojure need is a workaround for a missing feature, not a goal.
 *
 * `return` from the middle of a function is the one genuine mismatch: OCaml
 * has no early exit. Two cases, both handled rather than warned about:
 *   - a `return` in tail position (possibly behind an `if` with no `else`)
 *     is restructured into `if … then … else …`
 *   - a `return` from inside a loop can't be restructured, so the function
 *     body is wrapped in `let exception Ret_f of t in try … with Ret_f v -> v`
 *
 * The two things that are genuinely OCaml's own problem:
 *
 *  1. Separate float operators. `+ - * /` are int-only and `+. -. *. /.` are
 *     float-only, with no implicit promotion anywhere — C's `n / 2.0` has to
 *     become `float_of_int n /. 2.0` or it does not compile. Everything about
 *     operand types is inferred from the IR here (see `isFloaty`). Integer
 *     division needs no special case at all: OCaml's `/` already truncates
 *     toward zero exactly like C's.
 *
 *  2. Precedence that is nothing like C's. `land` / `lor` / `lxor` sit at the
 *     same level as `*`, so they bind TIGHTER than comparison — the opposite
 *     of C, where `|` is looser than `==`. `a | b == c` therefore has to come
 *     out as `a lor (b = c)`. Also: `=` is structural equality (C's `==`),
 *     `!=` is *physical* inequality and must become `<>`, and `!` is deref,
 *     not negation, so C's `!x` is `not x`.
 *
 * `Printf.printf` is the lucky break — OCaml's format strings use the same
 * `%d` / `%s` / `%f` specifiers as C's, so the literal passes through almost
 * verbatim. "Almost": OCaml's Printf is type-checked, so `%ld` means Int32
 * and length modifiers have to be stripped, and a `%f` fed an int operand
 * needs an explicit `float_of_int`.
 */
import type { Backend, EmitResult } from "../core/pipeline";
import type { Expr, FunctionDecl, IRType, Module, Param, Stmt } from "../core/ir";
import { T } from "../core/ir";
import { warning, type Diagnostic } from "../core/diagnostics";

const INDENT = "  ";

/* ------------------------------------------------------------------ types -- */

/** `null` means "no annotation" — OCaml infers, and a guess would be worse. */
function typeName(t: IRType): string | null {
  switch (t.tag) {
    case "Int":
      return "int";
    case "Float":
    case "Double":
      return "float";
    case "Char":
      return "char";
    case "Bool":
      return "bool";
    case "String":
      return "string";
    case "Void":
      return "unit";
    case "Array": {
      const el = typeName(t.element);
      return el ? `${el} array` : null;
    }
    case "Unknown":
      return null;
  }
}

/** OCaml value for a C declaration with no initializer. */
function defaultFor(t: IRType): string {
  switch (t.tag) {
    case "Float":
    case "Double":
      return "0.0";
    case "Bool":
      return "false";
    case "Char":
      return "'\\000'";
    case "String":
      return '""';
    case "Array":
      return "[||]";
    case "Void":
      return "()";
    default:
      return "0";
  }
}

/* ------------------------------------------------------------ precedence -- */

/**
 * OCaml's binding power, loosest first. Not C's table and not Python's:
 * `land`/`lor`/`lxor`/`mod` live with `*`, and the shifts are right-associative
 * up with `**`.
 */
const OC_PRECEDENCE: Record<string, number> = {
  "||": 1,
  "&&": 2,
  "=": 3, "<>": 3, "<": 3, "<=": 3, ">": 3, ">=": 3,
  "^": 4,
  "+": 5, "-": 5, "+.": 5, "-.": 5,
  "*": 6, "/": 6, "*.": 6, "/.": 6, "mod": 6, "land": 6, "lor": 6, "lxor": 6,
  "lsl": 7, "asr": 7, "lsr": 7,
};

const RIGHT_ASSOC = new Set(["||", "&&", "lsl", "asr", "lsr"]);

const UNARY_PREC = 8;
const APP_PREC = 9;
/** `!x` binds tighter than application but looser than `.( )`. */
const DEREF_PREC = 10;
const FIELD_PREC = 11;
const ATOM_PREC = 99;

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

const FLOAT_CALLS = new Set([
  "sqrt", "fabs", "pow", "sin", "cos", "tan", "exp", "log", "log10",
  "atan", "atan2", "floor", "ceil", "fmod",
]);

function isFloaty(e: Expr, env: TypeEnv): boolean {
  switch (e.tag) {
    case "Literal":
      return e.kind === "float";
    case "Identifier": {
      const t = env.get(e.name);
      return t?.tag === "Float" || t?.tag === "Double";
    }
    case "Index": {
      const a = e.array.tag === "Identifier" ? env.get(e.array.name) : undefined;
      return a?.tag === "Array" && (a.element.tag === "Float" || a.element.tag === "Double");
    }
    case "Cast":
      return e.to.tag === "Float" || e.to.tag === "Double";
    case "Unary":
      return ["-", "+"].includes(e.op) && isFloaty(e.operand, env);
    case "Binary":
      return (
        ["+", "-", "*", "/", "%"].includes(e.op) &&
        (isFloaty(e.left, env) || isFloaty(e.right, env))
      );
    case "Call":
      return FLOAT_CALLS.has(e.callee);
    case "Conditional":
      return isFloaty(e.then, env) || isFloaty(e.otherwise, env);
    default:
      return false;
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
      const a = e.array.tag === "Identifier" ? env.get(e.array.name) : undefined;
      return a?.tag === "Array" && (a.element.tag === "Int" || a.element.tag === "Char");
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

/**
 * C has no bool: a comparison yields 0/1 and any nonzero value is true. OCaml
 * keeps `int` and `bool` strictly apart, so every crossing has to be made
 * explicit or the output does not type-check. `a | b == c` is the C idiom that
 * exposes it — correct re-parenthesisation gives `a lor (b = c)`, which is a
 * type error until the comparison is turned back into an int.
 */
function isBoolish(e: Expr, env: TypeEnv): boolean {
  switch (e.tag) {
    case "Literal":
      return e.kind === "bool";
    case "Identifier":
      return env.get(e.name)?.tag === "Bool";
    case "Unary":
      return e.prefix && e.op === "!";
    case "Binary":
      return ["==", "!=", "<", "<=", ">", ">=", "&&", "||"].includes(e.op);
    case "Conditional":
      return isBoolish(e.then, env) && isBoolish(e.otherwise, env);
    case "Cast":
      return e.to.tag === "Bool";
    default:
      return false;
  }
}

/** An operand OCaml will demand an `int` for. */
function intOperand(e: Expr, ctx: Ctx, min: number): string {
  if (isBoolish(e, ctx.env)) return `(if ${emitExpr(e, ctx, 0)} then 1 else 0)`;
  return emitExpr(e, ctx, min);
}

/** An operand OCaml will demand a `bool` for — C's `while (n)` is one. */
function boolOperand(e: Expr, ctx: Ctx, min: number): string {
  if (isBoolish(e, ctx.env)) return emitExpr(e, ctx, min);
  const prec = OC_PRECEDENCE["<>"];
  const zero = isFloaty(e, ctx.env) ? "0.0" : isIntegral(e, ctx.env) ? "0" : null;
  if (!zero) return emitExpr(e, ctx, min);
  const text = `${emitExpr(e, ctx, prec)} <> ${zero}`;
  return prec < min ? `(${text})` : text;
}

/** Every identifier an expression reads, for "does the body move this bound?". */
function freeNames(e: Expr, out: Set<string>): void {
  switch (e.tag) {
    case "Identifier":
      out.add(e.name);
      break;
    case "Binary":
      freeNames(e.left, out);
      freeNames(e.right, out);
      break;
    case "Unary":
    case "Cast":
      freeNames(e.tag === "Unary" ? e.operand : e.expr, out);
      break;
    case "Index":
      freeNames(e.array, out);
      freeNames(e.index, out);
      break;
    case "Conditional":
      freeNames(e.cond, out);
      freeNames(e.then, out);
      freeNames(e.otherwise, out);
      break;
    case "Call":
      for (const a of e.args) freeNames(a, out);
      break;
    case "ArrayAlloc":
      if (e.size) freeNames(e.size, out);
      break;
    default:
      break;
  }
}

/** Visit every expression in a statement tree. */
function walkExprs(stmts: Stmt[], visit: (e: Expr) => void): void {
  const expr = (e: Expr): void => {
    visit(e);
    switch (e.tag) {
      case "Binary":
        expr(e.left);
        expr(e.right);
        break;
      case "Unary":
        expr(e.operand);
        break;
      case "Cast":
        expr(e.expr);
        break;
      case "Index":
        expr(e.array);
        expr(e.index);
        break;
      case "Conditional":
        expr(e.cond);
        expr(e.then);
        expr(e.otherwise);
        break;
      case "Call":
        for (const a of e.args) expr(a);
        break;
      case "ArrayAlloc":
        if (e.size) expr(e.size);
        break;
      default:
        break;
    }
  };

  for (const s of stmts) {
    switch (s.tag) {
      case "VarDecl":
        if (s.init) expr(s.init);
        break;
      case "Assign":
        expr(s.target);
        expr(s.value);
        break;
      case "ExprStmt":
        expr(s.expr);
        break;
      case "If":
        expr(s.cond);
        walkExprs(s.then, visit);
        walkExprs(s.otherwise ?? [], visit);
        break;
      case "While":
      case "DoWhile":
        expr(s.cond);
        walkExprs(s.body, visit);
        break;
      case "ForRange":
        expr(s.start);
        expr(s.end);
        expr(s.step);
        walkExprs(s.body, visit);
        break;
      case "ForC":
        if (s.init) walkExprs([s.init], visit);
        if (s.cond) expr(s.cond);
        if (s.update) walkExprs([s.update], visit);
        walkExprs(s.body, visit);
        break;
      case "Return":
        if (s.value) expr(s.value);
        break;
      default:
        break;
    }
  }
}

/**
 * The C frontend types a `int a[]` parameter as plain `int` — the brackets are
 * stripped before the type is read. An annotation of `int` on something the
 * body indexes will not compile, so the body's own use is the better evidence.
 */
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

/* ------------------------------------------------------------- mutability -- */

/** Names assigned through a bare identifier — these need a `ref` cell. */
function collectMutated(stmts: Stmt[], out: Set<string>): void {
  for (const s of stmts) {
    switch (s.tag) {
      case "Assign":
        if (s.target.tag === "Identifier") out.add(s.target.name);
        break;
      case "ExprStmt":
        // `scanf("%d", &x)` writes x; the frontend already dropped the `&`.
        if (s.expr.tag === "Call" && s.expr.callee === "scanf") {
          for (const a of s.expr.args.slice(1)) {
            if (a.tag === "Identifier") out.add(a.name);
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

/** Names a C declaration introduced, so a `ForRange` counter can be told apart. */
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
      case "ForRange":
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

/** Every `ForRange` counter name in the tree. */
function collectCounters(stmts: Stmt[], out: Set<string>): void {
  for (const s of stmts) {
    switch (s.tag) {
      case "ForRange":
        out.add(s.varName);
        collectCounters(s.body, out);
        break;
      case "If":
        collectCounters(s.then, out);
        collectCounters(s.otherwise ?? [], out);
        break;
      case "While":
      case "DoWhile":
      case "ForC":
        collectCounters(s.body, out);
        break;
      default:
        break;
    }
  }
}

/** `Break` / `Continue` belonging to THIS loop — a nested loop owns its own. */
function hasJump(stmts: Stmt[], tag: "Break" | "Continue"): boolean {
  return stmts.some((s) => {
    switch (s.tag) {
      case "Break":
      case "Continue":
        return s.tag === tag;
      case "If":
        return hasJump(s.then, tag) || hasJump(s.otherwise ?? [], tag);
      default:
        return false;
    }
  });
}

function hasReturn(stmts: Stmt[]): boolean {
  return stmts.some((s) => {
    switch (s.tag) {
      case "Return":
        return true;
      case "If":
        return hasReturn(s.then) || hasReturn(s.otherwise ?? []);
      case "While":
      case "DoWhile":
      case "ForRange":
      case "ForC":
        return hasReturn(s.body);
      default:
        return false;
    }
  });
}

/** A `return` under a loop can't be restructured into if/else — needs the exception. */
function hasReturnInLoop(stmts: Stmt[]): boolean {
  return stmts.some((s) => {
    switch (s.tag) {
      case "While":
      case "DoWhile":
      case "ForRange":
      case "ForC":
        return hasReturn(s.body);
      case "If":
        return hasReturnInLoop(s.then) || hasReturnInLoop(s.otherwise ?? []);
      default:
        return false;
    }
  });
}

/** True when the block always leaves the function. */
function terminates(stmts: Stmt[]): boolean {
  const last = stmts[stmts.length - 1];
  if (!last) return false;
  if (last.tag === "Return") return true;
  if (last.tag === "If") {
    return terminates(last.then) && !!last.otherwise && terminates(last.otherwise);
  }
  return false;
}

/* -------------------------------------------------------------- expressions -- */

interface LoopFrame {
  brk: string | null;
  cont: string | null;
}

interface Ctx {
  env: TypeEnv;
  /** Names bound as `ref`; every read of one is `!name`. */
  refs: Set<string>;
  diags: Diagnostic[];
  loops: LoopFrame[];
  /** Exception constructor used for early `return`, when one is needed. */
  retExn: string | null;
  /** main()'s `return 0` has nowhere to go. */
  dropReturn: boolean;
  counter: { n: number };
}

const fresh = (ctx: Ctx, stem: string): string => `${stem}_${++ctx.counter.n}`;

const INT_BINARY: Record<string, string> = {
  "==": "=", "!=": "<>",
  "&&": "&&", "||": "||",
  "%": "mod", "&": "land", "|": "lor", "^": "lxor", "<<": "lsl", ">>": "asr",
};

const FLOAT_BINARY: Record<string, string> = {
  "+": "+.", "-": "-.", "*": "*.", "/": "/.",
};

function emitExpr(e: Expr, ctx: Ctx, min = 0): string {
  const wrap = (text: string, prec: number) => (prec < min ? `(${text})` : text);

  switch (e.tag) {
    case "Literal":
      switch (e.kind) {
        case "bool":
          return e.value === "true" ? "true" : "false";
        case "char":
          return `'${e.value.slice(1, -1)}'`;
        case "float":
          // OCaml needs a decimal point: `1e9` is fine, `1.` is fine, `1` is int.
          return /[.eE]/.test(e.value) ? e.value : `${e.value}.0`;
        default:
          return e.value;
      }

    case "Identifier":
      if (e.name === "NULL") {
        ctx.diags.push(warning("OCaml backend: NULL has no OCaml form — emitted as `None`."));
        return "None";
      }
      return ctx.refs.has(e.name) ? wrap(`!${e.name}`, DEREF_PREC) : e.name;

    case "Binary":
      return emitBinary(e, ctx, min);

    case "Unary": {
      if (!e.prefix || e.op === "++" || e.op === "--") {
        ctx.diags.push(
          warning(`OCaml backend: '${e.op}' used as a value has no OCaml form — operand kept.`),
        );
        return emitExpr(e.operand, ctx, min);
      }
      if (e.op === "!") return wrap(`not ${boolOperand(e.operand, ctx, APP_PREC + 1)}`, APP_PREC);
      if (e.op === "~") return wrap(`lnot ${intOperand(e.operand, ctx, APP_PREC + 1)}`, APP_PREC);
      if (e.op === "+") return emitExpr(e.operand, ctx, min);
      const op = isFloaty(e.operand, ctx.env) ? "-." : "-";
      // Fold `- 1` into the literal; OCaml accepts either but only one reads well.
      if (e.operand.tag === "Literal" && (e.operand.kind === "int" || e.operand.kind === "float")) {
        return wrap(`-${emitExpr(e.operand, ctx, ATOM_PREC)}`, UNARY_PREC);
      }
      return wrap(`${op} ${emitExpr(e.operand, ctx, UNARY_PREC)}`, UNARY_PREC);
    }

    case "Index":
      return `${emitExpr(e.array, ctx, FIELD_PREC)}.(${emitExpr(e.index, ctx, 0)})`;

    case "Conditional":
      // `if … then … else …` is looser than every operator here, so it is
      // always parenthesised rather than reasoned about.
      return `(if ${boolOperand(e.cond, ctx, 0)} then ${emitExpr(e.then, ctx, 0)} else ${emitExpr(e.otherwise, ctx, 0)})`;

    case "ArrayAlloc":
      return e.size
        ? wrap(
            `Array.make ${emitExpr(e.size, ctx, APP_PREC + 1)} ${defaultFor(e.element)}`,
            APP_PREC,
          )
        : "[||]";

    case "Cast":
      return emitCast(e, ctx, min);

    case "Call":
      return emitCallExpr(e, ctx, min);

    case "RawExpr":
      return e.text;
  }
}

function emitBinary(e: Expr & { tag: "Binary" }, ctx: Ctx, min: number): string {
  const floaty = isFloaty(e.left, ctx.env) || isFloaty(e.right, ctx.env);

  if (floaty && e.op === "%") {
    // No float `mod` operator; `mod_float` is a plain function.
    return (APP_PREC < min ? (s: string) => `(${s})` : (s: string) => s)(
      `mod_float ${emitFloatOperand(e.left, ctx, APP_PREC + 1)} ${emitFloatOperand(e.right, ctx, APP_PREC + 1)}`,
    );
  }

  const op = (floaty ? FLOAT_BINARY[e.op] : undefined) ?? INT_BINARY[e.op] ?? e.op;
  const prec = OC_PRECEDENCE[op] ?? ATOM_PREC;
  const bump = RIGHT_ASSOC.has(op) ? [1, 0] : [0, 1];

  // Which OCaml type each operand has to have is decided by the operator, and
  // C will happily have handed us the other one.
  const kind: "bool" | "float" | "int" | "any" =
    op === "&&" || op === "||" ? "bool"
    : floaty ? "float"
    : ["=", "<>", "<", "<=", ">", ">="].includes(op) ? "any"
    : "int";

  const side = (x: Expr, extra: number) => {
    const m = prec + extra;
    switch (kind) {
      case "bool":
        return boolOperand(x, ctx, m);
      case "float":
        return emitFloatOperand(x, ctx, m);
      case "int":
        return intOperand(x, ctx, m);
      default:
        return emitExpr(x, ctx, m);
    }
  };

  return (prec < min ? (s: string) => `(${s})` : (s: string) => s)(
    `${side(e.left, bump[0])} ${op} ${side(e.right, bump[1])}`,
  );
}

/** C promotes int to double silently; OCaml refuses to, so say it out loud. */
function emitFloatOperand(e: Expr, ctx: Ctx, min: number): string {
  if (isIntegral(e, ctx.env)) {
    return (APP_PREC < min ? (s: string) => `(${s})` : (s: string) => s)(
      `float_of_int ${emitExpr(e, ctx, APP_PREC + 1)}`,
    );
  }
  return emitExpr(e, ctx, min);
}

function emitCast(e: Expr & { tag: "Cast" }, ctx: Ctx, min: number): string {
  const app = (text: string) => (APP_PREC < min ? `(${text})` : text);
  const operand = (m: number) => emitExpr(e.expr, ctx, m);

  switch (e.to.tag) {
    case "Int":
      // C's cast-to-int truncates toward zero; so does `int_of_float`.
      if (isFloaty(e.expr, ctx.env)) return app(`int_of_float ${operand(APP_PREC + 1)}`);
      return operand(min);
    case "Float":
    case "Double":
      if (isIntegral(e.expr, ctx.env)) return app(`float_of_int ${operand(APP_PREC + 1)}`);
      return operand(min);
    case "Char":
      if (isIntegral(e.expr, ctx.env)) return app(`Char.chr ${operand(APP_PREC + 1)}`);
      return operand(min);
    case "Bool":
      return app(`(${operand(0)}) <> 0`);
    default:
      // A pointer cast carries Unknown — nothing to say about it here.
      return operand(min);
  }
}

/* -------------------------------------------------------------- intrinsics -- */

interface FmtPiece {
  /** Literal text, already in target-string form. */
  text?: string;
  /** A conversion: the spec with length modifiers stripped, e.g. "%5.2f". */
  spec?: string;
  conv?: string;
}

/**
 * Split a C format literal into literal runs and conversions. Both OCaml's
 * `Printf` and C use `%d`/`%s`/`%f`, so a conversion mostly survives intact —
 * but OCaml reads `%ld` as Int32, so the length modifiers go.
 */
function parseFormat(fmt: string): FmtPiece[] {
  const inner = fmt.slice(1, -1); // drop the surrounding quotes
  const pieces: FmtPiece[] = [];
  let text = "";

  const flushText = () => {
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
    while (j < inner.length && /[hlLqjzt]/.test(inner[j])) j++; // dropped
    const conv = inner[j] ?? "d";
    flushText();
    pieces.push({ spec: spec + conv, conv });
    i = j;
  }
  flushText();
  return pieces;
}

const hasConversion = (pieces: FmtPiece[]): boolean => pieces.some((p) => p.conv !== undefined);

function rebuildFormat(pieces: FmtPiece[]): string {
  return pieces.map((p) => p.text ?? p.spec ?? "").join("");
}

/** `printf("%.2f\n", n)` with an int `n` is legal C and a type error in OCaml. */
function printfArg(conv: string, arg: Expr, ctx: Ctx): string {
  if (/[feEgG]/.test(conv)) return emitFloatOperand(arg, ctx, APP_PREC + 1);
  if (/[diuxXo]/.test(conv) && isBoolish(arg, ctx.env)) return intOperand(arg, ctx, 0);
  if (/[diuxXo]/.test(conv) && isFloaty(arg, ctx.env)) {
    ctx.diags.push(
      warning(`OCaml backend: printf '%${conv}' was given a float operand — truncating with int_of_float.`),
    );
    return `(int_of_float ${emitExpr(arg, ctx, APP_PREC + 1)})`;
  }
  return emitExpr(arg, ctx, APP_PREC + 1);
}

function emitPrintf(e: Expr & { tag: "Call" }, fmt: string, ctx: Ctx): string {
  const pieces = parseFormat(fmt);
  const rebuilt = rebuildFormat(pieces);

  if (!hasConversion(pieces)) {
    // `print_string` reads better than a one-argument Printf.
    return `print_string "${rebuilt}"`;
  }

  const convs = pieces.filter((p) => p.conv !== undefined);
  const args = e.args.slice(1);
  if (args.length < convs.length) {
    ctx.diags.push(
      warning(`OCaml backend: printf format wants ${convs.length} argument(s) but got ${args.length}.`),
    );
  }
  const rendered = args.map((a, k) => printfArg(convs[k]?.conv ?? "d", a, ctx));
  return `Printf.printf "${rebuilt}"${rendered.map((r) => " " + r).join("")}`;
}

/** Calls that are statements in their own right; may produce several lines. */
function emitCallStmt(e: Expr & { tag: "Call" }, indent: string, ctx: Ctx): string {
  const fmt =
    e.args[0]?.tag === "Literal" && e.args[0].kind === "string" ? e.args[0].value : null;

  if (e.callee === "printf" && fmt) return indent + emitPrintf(e, fmt, ctx);

  if (e.callee === "scanf" && fmt && e.args.length > 1) {
    // OCaml's Scanf is continuation-based; `(fun v -> v)` turns one read back
    // into a value so it can be stored into the ref the C code wrote to.
    const convs = parseFormat(fmt).filter((p) => p.conv !== undefined);
    const lines: string[] = [];
    e.args.slice(1).forEach((a, k) => {
      const conv = convs[k]?.conv ?? "d";
      const ocamlConv = /[feEgG]/.test(conv) ? "f" : /[s]/.test(conv) ? "s" : /[c]/.test(conv) ? "c" : "d";
      const read = `Scanf.scanf " %${ocamlConv}" (fun __v -> __v)`;
      if (a.tag === "Identifier" && ctx.refs.has(a.name)) {
        lines.push(`${indent}${a.name} := ${read}`);
      } else if (a.tag === "Index") {
        lines.push(`${indent}${emitExpr(a.array, ctx, FIELD_PREC)}.(${emitExpr(a.index, ctx, 0)}) <- ${read}`);
      } else {
        ctx.diags.push(
          warning("OCaml backend: scanf target is not a mutable binding — the read was dropped."),
        );
        lines.push(`${indent}ignore (${read})`);
      }
    });
    return lines.join(";\n");
  }

  return indent + emitCallExpr(e, ctx, 0);
}

function emitCallExpr(e: Expr & { tag: "Call" }, ctx: Ctx, min: number): string {
  const app = (text: string) => (APP_PREC < min ? `(${text})` : text);
  const arg = (k: number) => (e.args[k] ? emitExpr(e.args[k], ctx, APP_PREC + 1) : "()");
  const fmt =
    e.args[0]?.tag === "Literal" && e.args[0].kind === "string" ? e.args[0].value : null;

  switch (e.callee) {
    case "puts":
      return app(`print_endline ${arg(0)}`);
    case "printf":
      if (fmt) return app(emitPrintf(e, fmt, ctx));
      ctx.diags.push(
        warning("OCaml backend: printf with a non-literal format cannot be type-checked by OCaml's Printf."),
      );
      return app(`print_string ${arg(0)}`);
    case "strlen":
      return app(`String.length ${arg(0)}`);
    case "abs":
      return app(`abs ${arg(0)}`);
    case "fabs":
      return app(`abs_float ${arg(0)}`);
    case "sqrt":
      return app(`sqrt ${emitFloatOperand(e.args[0] ?? { tag: "RawExpr", text: "0.0" }, ctx, APP_PREC + 1)}`);
    case "pow":
      return (OC_PRECEDENCE["lsl"] < min ? (s: string) => `(${s})` : (s: string) => s)(
        `${emitFloatOperand(e.args[0] ?? { tag: "RawExpr", text: "0.0" }, ctx, 8)} ** ${emitFloatOperand(e.args[1] ?? { tag: "RawExpr", text: "0.0" }, ctx, 7)}`,
      );
    case "malloc":
    case "calloc":
    case "free":
      ctx.diags.push(warning(`OCaml backend: '${e.callee}' dropped — OCaml is garbage collected.`));
      return "()";
    default:
      if (e.args.length === 0) return app(`${e.callee} ()`);
      return app(`${e.callee}${e.args.map((_, k) => " " + arg(k)).join("")}`);
  }
}

/* ---------------------------------------------------------------- statements -- */

/** Constant-fold `end ± 1` so a `for` bound reads `9`, not `10 - 1`. */
function shiftBound(end: Expr, by: number, ctx: Ctx): string {
  if (end.tag === "Literal" && end.kind === "int" && /^-?\d+$/.test(end.value)) {
    return String(Number(end.value) + by);
  }
  const text = emitExpr(end, ctx, OC_PRECEDENCE["+"]);
  return by > 0 ? `${text} + ${by}` : `${text} - ${Math.abs(by)}`;
}

const loopBodyOf = (s: Stmt): Stmt[] => {
  switch (s.tag) {
    case "While":
    case "DoWhile":
    case "ForRange":
    case "ForC":
      return s.body;
    default:
      return [];
  }
};

/**
 * `Break` and `Continue` are locally-declared exceptions. Caught outside the
 * loop it is a break; caught inside the body it is a continue — and because the
 * catch sits inside the body, a desugared `ForC`'s update still runs, which is
 * the bug the Python backend has to warn about.
 */
function emitLoopStmt(s: Stmt, indent: string, ctx: Ctx): string {
  const body = loopBodyOf(s);
  const brk = hasJump(body, "Break") ? fresh(ctx, "Break") : null;
  const cont = hasJump(body, "Continue") ? fresh(ctx, "Continue") : null;
  ctx.loops.push({ brk, cont });

  const li = brk ? indent + INDENT + INDENT : indent;
  let core: string;
  switch (s.tag) {
    case "While":
      core = `${li}while ${boolOperand(s.cond, ctx, 0)} do\n${emitLoopBody(s.body, li + INDENT, ctx)}\n${li}done`;
      break;
    case "DoWhile":
      core = emitDoWhile(s, li, ctx);
      break;
    case "ForRange":
      core = emitForRange(s, li, ctx);
      break;
    case "ForC":
      core = emitForC(s, li, ctx);
      break;
    default:
      core = `${li}()`;
      break;
  }
  ctx.loops.pop();

  if (!brk) return core;
  return [
    `${indent}begin`,
    `${indent}${INDENT}let exception ${brk} in`,
    `${indent}${INDENT}try`,
    core,
    `${indent}${INDENT}with ${brk} -> ()`,
    `${indent}end`,
  ].join("\n");
}

function emitLoopBody(body: Stmt[], indent: string, ctx: Ctx): string {
  const cont = ctx.loops[ctx.loops.length - 1]?.cont ?? null;
  if (!cont) return emitBody(body, indent, ctx, T.Void);
  return [
    `${indent}let exception ${cont} in`,
    `${indent}try`,
    emitBody(body, indent + INDENT, ctx, T.Void),
    `${indent}with ${cont} -> ()`,
  ].join("\n");
}

function emitForRange(s: Stmt & { tag: "ForRange" }, indent: string, ctx: Ctx): string {
  const step = s.step.tag === "Literal" ? Number(s.step.value) : 1;
  const mutated = new Set<string>();
  collectMutated(s.body, mutated);
  const endNames = new Set<string>();
  freeNames(s.end, endNames);
  const endMoves = [...endNames].some((name) => mutated.has(name));
  const cmp = step > 0 ? (s.inclusive ? "<=" : "<") : s.inclusive ? ">=" : ">";
  const bump = (name: string) =>
    step >= 0 ? `${name} := !${name} + ${step}` : `${name} := !${name} - ${Math.abs(step)}`;

  // (A) The counter is a name C declared OUTSIDE the loop (`int i; for (i = …)`),
  // so its value after the loop is observable. OCaml's `for` binds a fresh
  // loop-scoped name, which would leave the outer one untouched — a wrong
  // answer, not just odd-looking code. Drive the existing ref instead.
  if (ctx.refs.has(s.varName)) {
    const i1 = indent + INDENT;
    return [
      `${indent}${s.varName} := ${emitExpr(s.start, ctx, 0)};`,
      `${indent}while !${s.varName} ${cmp} ${emitExpr(s.end, ctx, 0)} do`,
      emitLoopBody(s.body, i1, ctx) + ";",
      `${i1}${bump(s.varName)}`,
      `${indent}done`,
    ].join("\n");
  }

  // (B) The clean case the IR keeps `ForRange` for: OCaml's `for` binds the
  // counter immutably, which is exactly what `ForRange` means.
  if (Math.abs(step) === 1 && !mutated.has(s.varName) && !endMoves) {
    const dir = step > 0 ? "to" : "downto";
    const end = s.inclusive ? emitExpr(s.end, ctx, 0) : shiftBound(s.end, step > 0 ? -1 : 1, ctx);
    return `${indent}for ${s.varName} = ${emitExpr(s.start, ctx, 0)} ${dir} ${end} do\n${emitLoopBody(s.body, indent + INDENT, ctx)}\n${indent}done`;
  }

  // (C) Either the step is not ±1 (OCaml's `for` cannot step) or the body moves
  // the bound. The second half matters: `for … to n` reads `n` once, while C
  // re-tests `i < n` every iteration, so a body that decrements `n` gets a
  // different trip count. A `while` re-reads the bound and keeps C's meaning.
  const ctr = fresh(ctx, "__step");
  const i1 = indent + INDENT;
  const i2 = i1 + INDENT;
  return [
    `${indent}begin`,
    `${i1}let ${ctr} = ref (${emitExpr(s.start, ctx, 0)}) in`,
    `${i1}while !${ctr} ${cmp} ${emitExpr(s.end, ctx, 0)} do`,
    `${i2}let ${s.varName} = !${ctr} in`,
    emitLoopBody(s.body, i2, ctx) + ";",
    `${i2}${bump(ctr)}`,
    `${i1}done`,
    `${indent}end`,
  ].join("\n");
}

function emitDoWhile(s: Stmt & { tag: "DoWhile" }, indent: string, ctx: Ctx): string {
  // A local `let rec` is a real do-while: the body runs before the test, and
  // the self-call is in tail position so it does not grow the stack.
  const name = fresh(ctx, "__do");
  const i1 = indent + INDENT;
  return [
    `${indent}begin`,
    `${i1}let rec ${name} () =`,
    emitLoopBody(s.body, i1 + INDENT, ctx) + ";",
    `${i1}${INDENT}if ${boolOperand(s.cond, ctx, 0)} then ${name} ()`,
    `${i1}in ${name} ()`,
    `${indent}end`,
  ].join("\n");
}

function emitForC(s: Stmt & { tag: "ForC" }, indent: string, ctx: Ctx): string {
  const inner = indent + INDENT;
  const parts = [`${indent}while ${s.cond ? boolOperand(s.cond, ctx, 0) : "true"} do`];
  if (s.update) {
    parts.push(emitLoopBody(s.body, inner, ctx) + ";");
    parts.push(emitStmt(s.update, inner, ctx));
  } else {
    parts.push(emitLoopBody(s.body, inner, ctx));
  }
  parts.push(`${indent}done`);
  return parts.join("\n");
}

function emitAssign(s: Stmt & { tag: "Assign" }, indent: string, ctx: Ctx): string {
  const compound = s.op !== "=" ? s.op.slice(0, -1) : null;
  const value = (read: Expr | null): string => {
    if (!compound) return emitExpr(s.value, ctx, 0);
    const synth: Expr = { tag: "Binary", op: compound, left: read ?? s.target, right: s.value };
    return emitExpr(synth, ctx, 0);
  };

  if (s.target.tag === "Identifier") {
    if (!ctx.refs.has(s.target.name)) {
      ctx.diags.push(
        warning(`OCaml backend: '${s.target.name}' is assigned but not a mutable binding — assignment dropped.`),
      );
      return `${indent}()`;
    }
    return `${indent}${s.target.name} := ${value(s.target)}`;
  }

  if (s.target.tag === "Index") {
    // OCaml arrays are already mutable, so no ref cell is involved.
    const lhs = `${emitExpr(s.target.array, ctx, FIELD_PREC)}.(${emitExpr(s.target.index, ctx, 0)})`;
    return `${indent}${lhs} <- ${value(s.target)}`;
  }

  ctx.diags.push(warning("OCaml backend: assignment to a non-assignable target was dropped."));
  return `${indent}()`;
}

function emitIf(s: Stmt & { tag: "If" }, indent: string, ctx: Ctx): string {
  // `begin … end` is not decoration: OCaml binds `;` looser than `if`, so
  // `if c then a; b` means `(if c then a); b`.
  const inner = indent + INDENT;
  let out = `${indent}if ${boolOperand(s.cond, ctx, 0)} then begin\n${emitBody(s.then, inner, ctx, T.Void)}\n${indent}end`;
  let otherwise = s.otherwise;
  while (otherwise && otherwise.length === 1 && otherwise[0].tag === "If") {
    const chained = otherwise[0];
    out += ` else if ${boolOperand(chained.cond, ctx, 0)} then begin\n${emitBody(chained.then, inner, ctx, T.Void)}\n${indent}end`;
    otherwise = chained.otherwise;
  }
  if (otherwise && otherwise.length > 0) {
    out += ` else begin\n${emitBody(otherwise, inner, ctx, T.Void)}\n${indent}end`;
  }
  return out;
}

/** One statement in unit position. Never emits a trailing `;`. */
function emitStmt(s: Stmt, indent: string, ctx: Ctx): string {
  switch (s.tag) {
    case "VarDecl":
      // Reached only when a declaration is the last statement of a block.
      return `${indent}ignore (${s.init ? emitExpr(s.init, ctx, 0) : defaultFor(s.type)})`;

    case "Assign":
      return emitAssign(s, indent, ctx);

    case "ExprStmt":
      if (s.expr.tag === "Call") return emitCallStmt(s.expr, indent, ctx);
      return `${indent}ignore (${emitExpr(s.expr, ctx, 0)})`;

    case "If":
      return emitIf(s, indent, ctx);

    case "While":
    case "DoWhile":
    case "ForRange":
    case "ForC":
      return emitLoopStmt(s, indent, ctx);

    case "Return":
      if (ctx.dropReturn) return `${indent}()`;
      if (ctx.retExn) {
        return s.value
          ? `${indent}raise (${ctx.retExn} (${emitExpr(s.value, ctx, 0)}))`
          : `${indent}raise ${ctx.retExn}`;
      }
      ctx.diags.push(
        warning("OCaml backend: `return` here is not in tail position and could not be restructured."),
      );
      return `${indent}()`;

    case "Break": {
      const frame = ctx.loops[ctx.loops.length - 1];
      if (frame?.brk) return `${indent}raise ${frame.brk}`;
      ctx.diags.push(warning("OCaml backend: `break` outside a loop was dropped."));
      return `${indent}()`;
    }

    case "Continue": {
      const frame = ctx.loops[ctx.loops.length - 1];
      if (frame?.cont) return `${indent}raise ${frame.cont}`;
      ctx.diags.push(warning("OCaml backend: `continue` outside a loop was dropped."));
      return `${indent}()`;
    }

    case "RawStmt":
      return `${indent}() (* TODO: ${s.text} *)`;
  }
}

function bindingFor(s: Stmt & { tag: "VarDecl" }, ctx: Ctx): string {
  const init = s.init ? emitExpr(s.init, ctx, 0) : defaultFor(s.type);
  if (s.type.tag === "Array" && s.init && s.init.tag !== "ArrayAlloc") {
    ctx.diags.push(
      warning(`OCaml backend: array initializer for '${s.name}' was not understood by the C frontend.`),
    );
  }
  // An array is mutable already; only scalars that get assigned need a ref.
  const needsRef = ctx.refs.has(s.name);
  return `let ${s.name} = ${needsRef ? `ref (${init})` : init} in`;
}

/**
 * A block, as a single OCaml expression. `result` is the value the block must
 * produce — `Void` for a statement block, the function's return type when the
 * block is a function body.
 */
function emitBody(stmts: Stmt[], indent: string, ctx: Ctx, result: IRType): string {
  if (stmts.length === 0) {
    return indent + (result.tag === "Void" ? "()" : defaultFor(result));
  }

  const head = stmts[0];
  const rest = stmts.slice(1);

  // `ForC`'s init has to scope the loop, so hoist it out and re-enter.
  if (head.tag === "ForC" && head.init) {
    return emitBody([head.init, { ...head, init: undefined }, ...rest], indent, ctx, result);
  }

  if (head.tag === "VarDecl") {
    return `${indent}${bindingFor(head, ctx)}\n${emitBody(rest, indent, ctx, result)}`;
  }

  if (head.tag === "Return" && ctx.retExn) {
    return emitStmt(head, indent, ctx); // `raise` leaves; `rest` is unreachable
  }

  if (head.tag === "Return" && !ctx.retExn && !ctx.dropReturn) {
    if (rest.length > 0) {
      ctx.diags.push(warning("OCaml backend: statements after `return` are unreachable and were dropped."));
    }
    return indent + (head.value ? emitExpr(head.value, ctx, 0) : "()");
  }

  if (head.tag === "Return" && ctx.dropReturn) {
    // main()'s `return 0`: OCaml's entry point is `let () = …`, so it goes.
    return emitBody(rest, indent, ctx, result);
  }

  // C's early exit: `if (c) return x;  <rest>` is OCaml's `if c then x else <rest>`.
  if (head.tag === "If" && !ctx.retExn && terminates(head.then)) {
    const inner = indent + INDENT;
    const parts = [
      `${indent}if ${boolOperand(head.cond, ctx, 0)} then begin`,
      emitBody(head.then, inner, ctx, result),
    ];
    let tail: Stmt[] = [...(head.otherwise ?? []), ...rest];
    // `else { if … }` is OCaml's `else if` for as long as the chain runs.
    while (tail.length === 1 && tail[0].tag === "If" && terminates(tail[0].then)) {
      const chained = tail[0];
      parts.push(`${indent}end else if ${boolOperand(chained.cond, ctx, 0)} then begin`);
      parts.push(emitBody(chained.then, inner, ctx, result));
      tail = [...(chained.otherwise ?? [])];
    }
    parts.push(`${indent}end else begin`);
    parts.push(emitBody(tail, inner, ctx, result));
    parts.push(`${indent}end`);
    return parts.join("\n");
  }

  const line = emitStmt(head, indent, ctx);
  if (rest.length > 0) return `${line};\n${emitBody(rest, indent, ctx, result)}`;
  if (result.tag === "Void") return line;
  // A value-returning block that runs off the end: C would be undefined here.
  return `${line};\n${indent}${defaultFor(result)}`;
}

/* ----------------------------------------------------------- emit function -- */

function emitFunction(fn: FunctionDecl, out: string[], diags: Diagnostic[], globalRefs: Set<string>, globalTypes: TypeEnv): void {
  const env: TypeEnv = new Map(globalTypes);
  fn.params.forEach((p: Param) => env.set(p.name, p.type));
  collectTypes(fn.body, env);
  upgradeArrayParams(fn.body, env);

  // main()'s `return 0` has nowhere to go in `let () = …`.
  const body = fn.isEntry ? stripTrailingReturn(fn.body) : fn.body;

  const mutated = new Set<string>();
  collectMutated(body, mutated);

  // A `ForRange` whose counter was declared outside the loop is assigning to
  // that declaration, so the name has to be a ref even though no `Assign`
  // node mentions it. Without this the loop writes a shadowing binding and
  // the value read after the loop is the one from before it.
  const declared = new Set<string>(fn.params.map((pp) => pp.name));
  collectDeclared(body, declared);
  const counters = new Set<string>();
  collectCounters(body, counters);
  for (const c of counters) if (declared.has(c)) mutated.add(c);
  const refs = new Set(globalRefs);
  for (const name of mutated) {
    if (env.get(name)?.tag === "Array") continue; // OCaml arrays mutate in place
    refs.add(name);
  }

  const ctx: Ctx = {
    env,
    refs,
    diags,
    loops: [],
    retExn: null,
    dropReturn: !!fn.isEntry,
    counter: { n: 0 },
  };

  const result = fn.isEntry ? T.Void : fn.returnType;
  const needsExn = !fn.isEntry && hasReturnInLoop(body);
  if (needsExn) ctx.retExn = `Ret_${fn.name}`;

  // A parameter OCaml hands over immutably but C writes to: re-bind as a ref.
  const paramRebinds = fn.params
    .filter((p) => refs.has(p.name) && p.type.tag !== "Array")
    .map((p) => `let ${p.name} = ref ${p.name} in`);

  const header = fn.isEntry
    ? "let () ="
    : `let rec ${fn.name} ${signature(fn, env)} =`;

  out.push(header);

  const base = INDENT;
  const lines: string[] = [];
  for (const rb of paramRebinds) lines.push(base + rb);

  if (needsExn) {
    const payload = result.tag === "Void" ? "" : ` of ${typeName(result) ?? "int"}`;
    lines.push(`${base}let exception ${ctx.retExn}${payload} in`);
    lines.push(`${base}try`);
    lines.push(emitBody(body, base + INDENT, ctx, result));
    lines.push(
      result.tag === "Void"
        ? `${base}with ${ctx.retExn} -> ()`
        : `${base}with ${ctx.retExn} __ret -> __ret`,
    );
  } else {
    lines.push(emitBody(body, base, ctx, result));
  }

  out.push(lines.join("\n"));
  out.push("");
}

function stripTrailingReturn(stmts: Stmt[]): Stmt[] {
  const out = [...stmts];
  while (out.length > 0 && out[out.length - 1].tag === "Return") out.pop();
  return out;
}

/** `(n : int) (xs : int array) : int`, with annotations dropped where Unknown. */
function signature(fn: FunctionDecl, env: TypeEnv): string {
  const params = fn.params.map((p) => {
    const t = typeName(env.get(p.name) ?? p.type);
    return t ? `(${p.name} : ${t})` : p.name;
  });
  if (params.length === 0) params.push("()");
  const ret = typeName(fn.returnType);
  return ret ? `${params.join(" ")} : ${ret}` : params.join(" ");
}

/* ------------------------------------------------------------------ export -- */

export const ocamlBackend: Backend = {
  id: "ocaml",
  emit(ir: Module): EmitResult {
    const out: string[] = [];
    const diags: Diagnostic[] = [];

    const globalTypes: TypeEnv = new Map();
    for (const top of ir.body) {
      if (top.tag === "GlobalVar") globalTypes.set(top.name, top.type);
    }

    // A global is a ref if ANY function writes to it, so decide before emitting.
    const globalMutated = new Set<string>();
    for (const top of ir.body) {
      if (top.tag === "FunctionDecl") collectMutated(top.body, globalMutated);
    }
    const globalRefs = new Set<string>();
    for (const name of globalMutated) {
      if (!globalTypes.has(name)) continue;
      if (globalTypes.get(name)?.tag === "Array") continue;
      globalRefs.add(name);
    }

    for (const top of ir.body) {
      if (top.tag === "FunctionDecl") {
        emitFunction(top, out, diags, globalRefs, globalTypes);
      } else {
        const ctx: Ctx = {
          env: globalTypes,
          refs: globalRefs,
          diags,
          loops: [],
          retExn: null,
          dropReturn: false,
          counter: { n: 0 },
        };
        const init = top.init ? emitExpr(top.init, ctx, 0) : defaultFor(top.type);
        out.push(`let ${top.name} = ${globalRefs.has(top.name) ? `ref (${init})` : init}`);
        out.push("");
      }
    }

    const code = out.join("\n").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n");
    return {
      code: (code.trim() ? code.trim() : "(* (nothing to translate) *)") + "\n",
      diagnostics: diags,
    };
  },
};
