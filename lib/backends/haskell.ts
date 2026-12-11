/*
 * HASKELL BACKEND  —  IR Module  ─▶  Haskell source
 * =====================================================================
 * This is the backend the IR's second rule was written for. "Loops keep their
 * intent" costs the imperative backends nothing; here it is the difference
 * between emitting a fold and emitting nothing usable at all, because Haskell
 * has no assignment, no `break`, no `continue` and no early `return`. Every
 * one of those has to be re-derived from the shape of the IR.
 *
 * Two decisions dominate the file.
 *
 * -- Which functions are in IO -------------------------------------------
 * `printf` is not a function you can call from a pure one, so whether a C
 * function becomes `Int -> Int` or `Int -> IO Int` is not a stylistic choice:
 * get it wrong and the signature contradicts the body and nothing compiles.
 * It is decided by a fixpoint over the call graph (`classifyIO`): a function
 * is IO if it does I/O itself, if it calls a function that does, or if it
 * returns `void` — a C function returning nothing exists for its effects.
 * Everything downstream reads that one bit: `main = do …` and a factorial as
 * a bare equation come out of the same emitter.
 *
 * -- What a mutating loop becomes ----------------------------------------
 * Three strategies, in order of preference, and the IR's `ForRange` vs `ForC`
 * split is what makes the first two possible at all:
 *
 *   1. FOLD. A `ForRange` whose body is a single assignment into one outer
 *      variable is `foldl'` over the range — `sum += i` is literally what a
 *      fold is for. Also `forM_ [a..b]` when the body only does I/O and
 *      mutates nothing: a range with no accumulator is exactly that.
 *
 *   2. TAIL-RECURSIVE ACCUMULATOR. Anything else that mutates becomes a local
 *      `go` whose parameters are the names the body assigns to, worked out by
 *      `collectMutated`, and whose result is those names' final values. The
 *      body is compiled in SSA form: each assignment binds a FRESH name and
 *      later reads are redirected to it (`ctx.renames`), which is what keeps
 *      C's sequential semantics — `x = x + 1; y = x * 2` has to see the new x.
 *      `break` is a return of the accumulators, `continue` is a recursive call
 *      with them, so the common `if (c) break;` / `if (c) continue;` shapes
 *      survive, and so does `if (c) return v;` inside a loop in a pure
 *      function, where `go`'s result type is the function's own.
 *
 *   3. WARN AND APPROXIMATE. A `break` not in that shape, a `return` out of a
 *      loop that also accumulates, and a written-to global have no form here
 *      at all, so they get a `warning(...)` rather than quiet wrong output.
 *
 * Smaller things that still change what a program computes:
 *
 *   - `div` FLOORS and C truncates toward zero, so `-7 / 2` is -4 in Haskell
 *     and -3 in C. `quot` / `rem` are the truncating pair and are what gets
 *     emitted. Using `div` here would be a silently wrong answer for negatives.
 *   - No implicit promotion. C's `x / n` with a double and an int needs an
 *     explicit `fromIntegral`, and `printf "%f"` fed an int likewise.
 *   - Haskell's fixities are not C's: `.&.` is infixl 7 — tighter than `==` —
 *     while C binds `&` looser than `==`. And comparisons are non-associative,
 *     so both operands of one need a tighter context than the operator itself.
 *   - Lists are immutable, so `a[i] = v` rebinds the whole list through
 *     `take`/`drop`. O(n) per write where C is O(1), but it is the right answer.
 *
 * `Text.Printf.printf` takes C-style format strings, which is the one place
 * this target gets off lightly — though it is type-checked, so `%ld` has to
 * lose its length modifier and `%u` becomes `%d`.
 */
import type { Backend, EmitResult } from "../core/pipeline";
import type { Expr, FunctionDecl, IRType, Module, Param, Stmt } from "../core/ir";
import { T } from "../core/ir";
import { warning, type Diagnostic } from "../core/diagnostics";

const INDENT = "  ";

/* ------------------------------------------------------------------ naming -- */

const HS_KEYWORDS = new Set([
  // Reserved words.
  "case", "class", "data", "default", "deriving", "do", "else", "foreign",
  "if", "import", "in", "infix", "infixl", "infixr", "instance", "let",
  "module", "newtype", "of", "then", "type", "where",
  // Prelude names: a top-level definition of one is legal but every use of it
  // is then an ambiguous occurrence, so shadowing has to be avoided outright.
  "main", "map", "sum", "product", "length", "take", "drop", "lines", "words",
  "id", "max", "min", "abs", "div", "mod", "quot", "rem", "print", "show",
  "read", "error", "gcd", "lcm", "even", "odd", "head", "last", "tail",
  "init", "null", "elem", "concat", "reverse", "filter", "foldr", "foldl",
  "zip", "unzip", "lookup", "replicate", "splitAt", "span", "all", "any",
  "and", "or", "not", "const", "flip", "curry", "uncurry", "fst", "snd",
  "succ", "pred", "floor", "ceiling", "round", "truncate", "sqrt", "exp",
  "log", "sin", "cos", "tan", "pi", "signum", "negate", "fromIntegral",
  "realToFrac", "putStr", "putStrLn", "getLine", "readLn", "interact", "seq",
  "otherwise", "return", "pure", "fmap", "repeat", "iterate", "cycle",
  "maximum", "minimum", "compare", "subtract", "toEnum", "fromEnum",
]);

/** Haskell values start lowercase, and a Prelude clash is a real hazard. */
function sanitize(name: string): string {
  let n = name.replace(/[^A-Za-z0-9_']/g, "_");
  if (!/^[a-z]/.test(n)) n = `v_${n}`;
  if (HS_KEYWORDS.has(n)) n = `${n}_`;
  return n;
}

/* ------------------------------------------------------------------- types -- */

/** `null` means "no faithful Haskell type", which costs the signature. */
function sigType(t: IRType): string | null {
  switch (t.tag) {
    case "Int":
      return "Int";
    case "Float":
    case "Double":
      // Both become Double: a C program that mixes float and double would
      // otherwise need conversions Haskell will not insert.
      return "Double";
    case "Char":
      return "Char";
    case "Bool":
      return "Bool";
    case "String":
      return "String";
    case "Void":
      return "()";
    case "Array": {
      const el = sigType(t.element);
      return el ? `[${el}]` : null;
    }
    case "Unknown":
      return null;
  }
}

function defaultFor(t: IRType): string {
  switch (t.tag) {
    case "Float":
    case "Double":
      return "0.0";
    case "Bool":
      return "False";
    case "Char":
      return "'\\0'";
    case "String":
      return '""';
    case "Array":
      return "[]";
    case "Void":
      return "()";
    default:
      return "0";
  }
}

/* -------------------------------------------------------------- precedence -- */

/** Haskell's declared fixities. `.&.` with `*`, `.|.` below `+` — not C's order. */
const HS_PRECEDENCE: Record<string, number> = {
  "||": 2,
  "&&": 3,
  "==": 4, "/=": 4, "<": 4, "<=": 4, ">": 4, ">=": 4,
  ".|.": 5,
  "+": 6, "-": 6, "`xor`": 6,
  "*": 7, "/": 7, ".&.": 7, "`quot`": 7, "`rem`": 7, "`mod'`": 7,
  "`shiftL`": 8, "`shiftR`": 8, "**": 8,
  "!!": 9,
};

const HS_RIGHT = new Set(["||", "&&", "**"]);
/** `a == b == c` is a parse error, so a comparison's operands need prec + 1. */
const HS_NONASSOC = new Set(["==", "/=", "<", "<=", ">", ">="]);

const APP_PREC = 10;
const ATOM_PREC = 99;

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

/** C has no bool; Haskell will not accept one where an Int belongs, or vice versa. */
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

/* --------------------------------------------------------------- IR walking -- */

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

/** `int a[]` arrives typed as plain `int`; the body's indexing is better evidence. */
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

/** Every identifier an expression reads. */
function freeNames(e: Expr, out: Set<string>): void {
  walkExpr(e, (x) => {
    if (x.tag === "Identifier") out.add(x.name);
  });
}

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

const rootName = (e: Expr): string | null =>
  e.tag === "Identifier" ? e.name : e.tag === "Index" ? rootName(e.array) : null;

/**
 * Names the block writes to. In Haskell a list write rebinds the whole list,
 * so `a[i] = v` counts as mutating `a` — unlike OCaml, where arrays are
 * already mutable and only scalars need anything doing.
 */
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

function hasAnyIO(stmts: Stmt[], ioFns: Set<string>): boolean {
  let found = false;
  walkExprs(stmts, (e) => {
    if (e.tag === "Call" && (IO_CALLS.has(e.callee) || ioFns.has(e.callee))) found = true;
  });
  return found;
}

const IO_CALLS = new Set([
  "printf", "puts", "scanf", "putchar", "getchar", "gets", "fgets", "fputs",
  "fprintf", "perror", "exit", "putc", "getc",
]);

/**
 * Which functions are in IO, by fixpoint over the call graph. A void return
 * counts: a C function that returns nothing is there for its effects.
 */
function classifyIO(ir: Module): Set<string> {
  const io = new Set<string>();
  const fns = ir.body.filter((t): t is FunctionDecl => t.tag === "FunctionDecl");
  for (const fn of fns) {
    if (fn.isEntry || fn.returnType.tag === "Void") io.add(fn.name);
  }
  for (;;) {
    let changed = false;
    for (const fn of fns) {
      if (io.has(fn.name)) continue;
      if (hasAnyIO(fn.body, io)) {
        io.add(fn.name);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return io;
}

/* --------------------------------------------------------------- the context -- */

/** How a `break` / `continue` / fall-through behaves inside the loop being emitted. */
interface LoopFrame {
  /** Recurse with the accumulators as they currently stand. */
  recur: () => string;
  /** Leave the loop, yielding the accumulators as they currently stand. */
  exit: () => string;
  /** `return v` inside the loop, when `go` has the function's own result type. */
  ret: ((value: Expr | undefined) => string) | null;
}

interface Ctx {
  env: TypeEnv;
  /** C name → the Haskell binding currently holding its value (SSA). */
  renames: Map<string, string>;
  used: Set<string>;
  diags: Diagnostic[];
  counter: { n: number };
  /** Module-level imports this function has turned out to need. */
  needs: Set<string>;
  ioFns: Set<string>;
  loops: LoopFrame[];
  /** Globals C writes to, which have no Haskell form. */
  badGlobals: Set<string>;
}

function fresh(ctx: Ctx, base: string): string {
  const stem = sanitize(base);
  if (!ctx.used.has(stem)) {
    ctx.used.add(stem);
    return stem;
  }
  const root = stem.replace(/_+$/, "");
  let name = `${root}_${++ctx.counter.n}`;
  while (ctx.used.has(name)) name = `${root}_${++ctx.counter.n}`;
  ctx.used.add(name);
  return name;
}

/** Give `name` a new binding and redirect every later read to it. */
function bind(ctx: Ctx, name: string): string {
  const hs = fresh(ctx, name);
  ctx.renames.set(name, hs);
  return hs;
}

const cur = (ctx: Ctx, name: string): string => ctx.renames.get(name) ?? sanitize(name);

const snapshot = (ctx: Ctx): Map<string, string> => new Map(ctx.renames);
const restore = (ctx: Ctx, snap: Map<string, string>): void => {
  ctx.renames = snap;
};

/* -------------------------------------------------------------- expressions -- */

function binaryToken(op: string, floaty: boolean, ctx: Ctx): string {
  switch (op) {
    case "==":
      return "==";
    case "!=":
      return "/=";
    case "/":
      // `div` floors; C truncates toward zero. `quot` is the one that matches.
      return floaty ? "/" : "`quot`";
    case "%":
      if (floaty) {
        ctx.needs.add("fixed");
        return "`mod'`";
      }
      return "`rem`";
    case "&":
      ctx.needs.add("bits");
      return ".&.";
    case "|":
      ctx.needs.add("bits");
      return ".|.";
    case "^":
      ctx.needs.add("bits");
      return "`xor`";
    case "<<":
      ctx.needs.add("bits");
      return "`shiftL`";
    case ">>":
      ctx.needs.add("bits");
      return "`shiftR`";
    default:
      return op;
  }
}

function emitExpr(e: Expr, ctx: Ctx, min = 0): string {
  const wrap = (text: string, prec: number) => (prec < min ? `(${text})` : text);

  switch (e.tag) {
    case "Literal":
      switch (e.kind) {
        case "bool":
          return e.value === "true" ? "True" : "False";
        case "char":
          return `'${e.value.slice(1, -1)}'`;
        case "float":
          return /[.eE]/.test(e.value) ? e.value : `${e.value}.0`;
        default:
          return e.value;
      }

    case "Identifier":
      if (e.name === "NULL") {
        ctx.diags.push(warning("Haskell backend: NULL has no Haskell form — emitted as `Nothing`."));
        return "Nothing";
      }
      if (ctx.badGlobals.has(e.name)) {
        ctx.diags.push(
          warning(`Haskell backend: '${e.name}' is a global the program writes to — Haskell has no mutable top-level binding, so the reads see its initial value.`),
        );
      }
      return cur(ctx, e.name);

    case "Binary": {
      const floaty = isFloaty(e.left, ctx.env) || isFloaty(e.right, ctx.env);
      const op = binaryToken(e.op, floaty, ctx);
      const prec = HS_PRECEDENCE[op] ?? ATOM_PREC;

      const kind: "bool" | "float" | "int" | "any" =
        op === "&&" || op === "||" ? "bool"
        : floaty ? "float"
        : HS_NONASSOC.has(op) ? "any"
        : "int";

      const bump = HS_NONASSOC.has(op) ? [1, 1] : HS_RIGHT.has(op) ? [1, 0] : [0, 1];
      const side = (x: Expr, extra: number) => {
        const m = prec + extra;
        switch (kind) {
          case "bool":
            return boolOperand(x, ctx, m);
          case "float":
            return floatOperand(x, ctx, m);
          case "int":
            return intOperand(x, ctx, m);
          default:
            return emitExpr(x, ctx, m);
        }
      };
      return wrap(`${side(e.left, bump[0])} ${op} ${side(e.right, bump[1])}`, prec);
    }

    case "Unary": {
      if (!e.prefix || e.op === "++" || e.op === "--") {
        ctx.diags.push(
          warning(`Haskell backend: '${e.op}' used as a value has no Haskell form — operand kept.`),
        );
        return emitExpr(e.operand, ctx, min);
      }
      if (e.op === "!") return wrap(`not ${boolOperand(e.operand, ctx, APP_PREC + 1)}`, APP_PREC);
      if (e.op === "~") {
        ctx.needs.add("bits");
        return wrap(`complement ${intOperand(e.operand, ctx, APP_PREC + 1)}`, APP_PREC);
      }
      if (e.op === "+") return emitExpr(e.operand, ctx, min);
      // `negate` sidesteps every unary-minus parsing trap Haskell has.
      if (e.operand.tag === "Literal" && (e.operand.kind === "int" || e.operand.kind === "float")) {
        return `(-${emitExpr(e.operand, ctx, ATOM_PREC)})`;
      }
      return wrap(`negate ${emitExpr(e.operand, ctx, APP_PREC + 1)}`, APP_PREC);
    }

    case "Index":
      return wrap(
        `${emitExpr(e.array, ctx, HS_PRECEDENCE["!!"])} !! ${emitExpr(e.index, ctx, HS_PRECEDENCE["!!"] + 1)}`,
        HS_PRECEDENCE["!!"],
      );

    case "Conditional":
      // `if … then … else …` is looser than any operator, so always parenthesise.
      return `(if ${boolOperand(e.cond, ctx, 0)} then ${emitExpr(e.then, ctx, 0)} else ${emitExpr(e.otherwise, ctx, 0)})`;

    case "ArrayAlloc":
      return e.size
        ? wrap(`replicate ${emitExpr(e.size, ctx, APP_PREC + 1)} ${defaultFor(e.element)}`, APP_PREC)
        : "[]";

    case "Cast":
      return emitCast(e, ctx, min);

    case "Call":
      return emitCallExpr(e, ctx, min);

    case "RawExpr":
      return e.text;
  }
}

/** At a `let`/`return` boundary an `if` expression needs no parentheses. */
function emitTop(e: Expr, ctx: Ctx): string {
  if (e.tag === "Conditional") {
    return `if ${boolOperand(e.cond, ctx, 0)} then ${emitExpr(e.then, ctx, 0)} else ${emitExpr(e.otherwise, ctx, 0)}`;
  }
  return emitExpr(e, ctx, 0);
}

function intOperand(e: Expr, ctx: Ctx, min: number): string {
  if (isBoolish(e, ctx.env)) return `(if ${emitExpr(e, ctx, 0)} then 1 else 0)`;
  if (isFloaty(e, ctx.env)) return `(truncate ${emitExpr(e, ctx, APP_PREC + 1)} :: Int)`;
  return emitExpr(e, ctx, min);
}

/** C promotes int to double silently; Haskell refuses to. */
function floatOperand(e: Expr, ctx: Ctx, min: number): string {
  if (isIntegral(e, ctx.env)) return `(fromIntegral ${emitExpr(e, ctx, APP_PREC + 1)} :: Double)`;
  return emitExpr(e, ctx, min);
}

/** C's `while (n)`; Haskell's `Bool` is not a number. */
function boolOperand(e: Expr, ctx: Ctx, min: number): string {
  if (isBoolish(e, ctx.env)) return emitExpr(e, ctx, min);
  const zero = isFloaty(e, ctx.env) ? "0.0" : isIntegral(e, ctx.env) ? "0" : null;
  if (!zero) return emitExpr(e, ctx, min);
  const prec = HS_PRECEDENCE["/="];
  const text = `${emitExpr(e, ctx, prec + 1)} /= ${zero}`;
  return prec < min ? `(${text})` : text;
}

function emitCast(e: Expr & { tag: "Cast" }, ctx: Ctx, min: number): string {
  const app = (text: string) => (APP_PREC < min ? `(${text})` : text);
  switch (e.to.tag) {
    case "Int":
      // C's cast-to-int truncates toward zero; `truncate` does the same.
      if (isFloaty(e.expr, ctx.env)) return `(truncate ${emitExpr(e.expr, ctx, APP_PREC + 1)} :: Int)`;
      return emitExpr(e.expr, ctx, min);
    case "Float":
    case "Double":
      if (isIntegral(e.expr, ctx.env)) {
        return `(fromIntegral ${emitExpr(e.expr, ctx, APP_PREC + 1)} :: Double)`;
      }
      return emitExpr(e.expr, ctx, min);
    case "Char":
      ctx.needs.add("char");
      return app(`chr ${emitExpr(e.expr, ctx, APP_PREC + 1)}`);
    case "Bool":
      return `(${emitExpr(e.expr, ctx, 0)} /= 0)`;
    default:
      return emitExpr(e.expr, ctx, min);
  }
}

/* --------------------------------------------------------------- format strings -- */

interface FmtPiece {
  text?: string;
  spec?: string;
  conv?: string;
}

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
    while (j < inner.length && /[hlLqjzt]/.test(inner[j])) j++; // Text.Printf has no Int32 spec
    let conv = inner[j] ?? "d";
    if (conv === "u") conv = "d"; // Text.Printf has no unsigned conversion
    flush();
    pieces.push({ spec: spec + conv, conv });
    i = j;
  }
  flush();
  return pieces;
}

const hasConversion = (p: FmtPiece[]) => p.some((x) => x.conv !== undefined);
const rebuildFormat = (p: FmtPiece[]) => p.map((x) => x.text ?? x.spec ?? "").join("");

function printfArg(conv: string, arg: Expr, ctx: Ctx): string {
  if (/[feEgG]/.test(conv)) return floatOperand(arg, ctx, APP_PREC + 1);
  if (/[dixXo]/.test(conv)) return intOperand(arg, ctx, APP_PREC + 1);
  return emitExpr(arg, ctx, APP_PREC + 1);
}

function emitPrintf(e: Expr & { tag: "Call" }, fmt: string, ctx: Ctx): string {
  const pieces = parseFormat(fmt);
  const rebuilt = rebuildFormat(pieces);

  if (!hasConversion(pieces)) {
    // A plain string reads far better as putStrLn than as printf.
    if (rebuilt.endsWith("\\n")) return `putStrLn "${rebuilt.slice(0, -2)}"`;
    return `putStr "${rebuilt}"`;
  }

  ctx.needs.add("printf");
  const convs = pieces.filter((p) => p.conv !== undefined);
  const args = e.args.slice(1);
  if (args.length < convs.length) {
    ctx.diags.push(
      warning(`Haskell backend: printf format wants ${convs.length} argument(s) but got ${args.length}.`),
    );
  }
  const rendered = args.map((a, k) => printfArg(convs[k]?.conv ?? "d", a, ctx));
  return `printf "${rebuilt}"${rendered.map((r) => " " + r).join("")}`;
}

function emitCallExpr(e: Expr & { tag: "Call" }, ctx: Ctx, min: number): string {
  const app = (text: string) => (APP_PREC < min ? `(${text})` : text);
  const arg = (k: number) => (e.args[k] ? emitExpr(e.args[k], ctx, APP_PREC + 1) : "()");
  const fmt = e.args[0]?.tag === "Literal" && e.args[0].kind === "string" ? e.args[0].value : null;

  switch (e.callee) {
    case "puts":
      return app(`putStrLn ${arg(0)}`);
    case "printf":
      if (fmt) return app(emitPrintf(e, fmt, ctx));
      ctx.needs.add("printf");
      ctx.diags.push(
        warning("Haskell backend: printf with a non-literal format cannot be type-checked by Text.Printf."),
      );
      return app(`putStr ${arg(0)}`);
    case "strlen":
      return app(`length ${arg(0)}`);
    case "abs":
    case "fabs":
      return app(`abs ${arg(0)}`);
    case "sqrt":
      return app(`sqrt ${floatOperand(e.args[0] ?? { tag: "RawExpr", text: "0.0" }, ctx, APP_PREC + 1)}`);
    case "pow":
      return (HS_PRECEDENCE["**"] < min ? (s: string) => `(${s})` : (s: string) => s)(
        `${floatOperand(e.args[0] ?? { tag: "RawExpr", text: "0.0" }, ctx, 9)} ** ${floatOperand(e.args[1] ?? { tag: "RawExpr", text: "0.0" }, ctx, 8)}`,
      );
    case "malloc":
    case "calloc":
    case "free":
      ctx.diags.push(warning(`Haskell backend: '${e.callee}' dropped — Haskell is garbage collected.`));
      return "()";
    default:
      if (e.args.length === 0) return sanitize(e.callee);
      return app(`${sanitize(e.callee)}${e.args.map((_, k) => " " + arg(k)).join("")}`);
  }
}

/* ------------------------------------------------------------- range helpers -- */

function shiftBound(end: Expr, by: number, ctx: Ctx): string {
  if (end.tag === "Literal" && end.kind === "int" && /^-?\d+$/.test(end.value)) {
    return String(Number(end.value) + by);
  }
  const text = emitExpr(end, ctx, HS_PRECEDENCE["+"]);
  return by > 0 ? `${text} + ${by}` : `${text} - ${Math.abs(by)}`;
}

/** `[0 .. 9]`, or `[0, 3 .. 9]` when the step is not one. */
function rangeLiteral(s: Stmt & { tag: "ForRange" }, ctx: Ctx): string {
  const step = s.step.tag === "Literal" ? Number(s.step.value) : 1;
  const start = emitExpr(s.start, ctx, 0);
  const end = s.inclusive ? emitExpr(s.end, ctx, 0) : shiftBound(s.end, step > 0 ? -1 : 1, ctx);
  if (step === 1) return `[${start} .. ${end}]`;
  const second =
    s.start.tag === "Literal" && /^-?\d+$/.test(s.start.value)
      ? String(Number(s.start.value) + step)
      : step > 0 ? `${start} + ${step}` : `${start} - ${Math.abs(step)}`;
  return `[${start}, ${second} .. ${end}]`;
}

/** The four loop statements, kept as a discriminated union so `s.body` narrows. */
type LoopStmt = Extract<Stmt, { tag: "While" | "DoWhile" | "ForRange" | "ForC" }>;

const isLoop = (s: Stmt): s is LoopStmt =>
  s.tag === "While" || s.tag === "DoWhile" || s.tag === "ForRange" || s.tag === "ForC";

/** Outer names a loop body writes to — its accumulators. */
function accumulatorsOf(body: Stmt[]): string[] {
  const mutated = new Set<string>();
  collectMutated(body, mutated);
  const inner = new Set<string>();
  collectDeclared(body, inner);
  return [...mutated].filter((n) => !inner.has(n));
}

const tupleOf = (names: string[]): string =>
  names.length === 1 ? names[0] : `(${names.join(", ")})`;

/**
 * STRATEGY 1 — the fold. A `ForRange` whose body is one assignment into one
 * outer name is exactly `foldl'`: `sum += i` over `[0 .. 9]`. This is the case
 * the IR keeps `ForRange` separate from `ForC` for.
 */
function tryFold(s: Stmt & { tag: "ForRange" }, ctx: Ctx): { target: string; text: string } | null {
  if (s.body.length !== 1) return null;
  const only = s.body[0];
  if (only.tag !== "Assign" || only.target.tag !== "Identifier") return null;
  if (hasJump(s.body, "Break") || hasJump(s.body, "Continue") || hasJump(s.body, "Return")) return null;

  const target = only.target.name;
  const accs = accumulatorsOf(s.body);
  if (accs.length !== 1 || accs[0] !== target) return null;

  // A fold walks a list built up front. C re-tests `i < end` every iteration,
  // so a body that moves `end` gets a different trip count — that is a wrong
  // answer, not a style question, and the fold has to be refused.
  const endNames = new Set<string>();
  freeNames(s.end, endNames);
  if (endNames.has(target)) return null;

  ctx.needs.add("foldl");
  const range = rangeLiteral(s, ctx);
  const seed = cur(ctx, target);

  const snap = snapshot(ctx);
  const accName = fresh(ctx, "acc");
  const idxName = fresh(ctx, s.varName);
  ctx.renames.set(target, accName);
  ctx.renames.set(s.varName, idxName);
  const compound = only.op !== "=" ? only.op.slice(0, -1) : null;
  const valueExpr: Expr = compound
    ? { tag: "Binary", op: compound, left: only.target, right: only.value }
    : only.value;
  const step = emitExpr(valueExpr, ctx, 0);
  restore(ctx, snap);

  return {
    target,
    text: `foldl' (\\${accName} ${idxName} -> ${step}) ${seed} ${range}`,
  };
}

/* ---------------------------------------------------------------- IO emission -- */

/** True when the block always leaves — by return, or by a jump out of a loop. */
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

interface DoOpts {
  /**
   * What a fall-through off the end of this block does, built at the
   * indentation of wherever the fall-through actually happens — a `continue`
   * nested two `if`s deep is not at the loop body's own column.
   */
  tail: ((indent: string) => string[]) | null;
  /** Dropped `return` — main's `return 0`. */
  dropReturn: boolean;
  /** Non-void IO function: a tail `return v` becomes `return <v>`. */
  returns: boolean;
}

/**
 * The last statement of a `do` block has to be an expression: a trailing `let`
 * or `x <- …` is a parse error. A loop helper's result bind is exactly that,
 * and so is a declaration with nothing after it, so every `do` block this
 * backend opens goes through here.
 */
function closeDo(lines: string[], indent: string): string[] {
  if (lines.length === 0) return [`${indent}return ()`];
  const last = lines[lines.length - 1];
  const atTop = last.startsWith(indent) && !last.startsWith(`${indent} `);
  if (atTop && /^\s*(let\s|.*\s<-\s)/.test(last)) return [...lines, `${indent}return ()`];
  return lines;
}

function emitDo(stmts: Stmt[], indent: string, ctx: Ctx, opts: DoOpts): string[] {
  const inLoop = ctx.loops.length > 0;

  if (stmts.length === 0) return opts.tail ? opts.tail(indent) : [];

  const head = stmts[0];
  const rest = stmts.slice(1);
  const recurse = (ss: Stmt[]) => emitDo(ss, indent, ctx, opts);

  // `ForC`'s init belongs before the loop, not in it.
  if (head.tag === "ForC" && head.init) {
    return recurse([head.init, { ...head, init: undefined }, ...rest]);
  }

  // C's early exit. `if (c) return x;  <rest>` is a real if/else in Haskell,
  // which is what keeps most `return`s out of the warning path.
  if (head.tag === "If" && rest.length > 0 && terminates(head.then, inLoop)) {
    return recurse([{ ...head, otherwise: [...(head.otherwise ?? []), ...rest] }]);
  }

  const lines: string[] = [];
  switch (head.tag) {
    case "VarDecl": {
      const init = head.init ? emitTop(head.init, ctx) : defaultFor(head.type);
      if (head.type.tag === "Array" && head.init && head.init.tag !== "ArrayAlloc") {
        ctx.diags.push(
          warning(`Haskell backend: array initializer for '${head.name}' was not understood by the C frontend.`),
        );
      }
      lines.push(`${indent}let ${bind(ctx, head.name)} = ${init}`);
      break;
    }

    case "Assign":
      lines.push(...assignLines(head, indent, ctx));
      break;

    case "ExprStmt":
      lines.push(...callLines(head.expr, indent, ctx));
      break;

    case "If": {
      // When the `if` has an else, neither branch falls past it, so the
      // fall-through action belongs INSIDE both branches — emitting it after
      // the `if` as well would run it twice.
      const exhaustive =
        !!head.otherwise && head.otherwise.length > 0 && accumulatorsOf([head]).length === 0;
      const block = ifLines(head, indent, ctx, opts, exhaustive);
      if (exhaustive) return [...lines, ...block];
      lines.push(...block);
      break;
    }

    case "While":
    case "DoWhile":
    case "ForRange":
    case "ForC":
      lines.push(...loopLines(head, indent, ctx, opts));
      break;

    case "Return":
      if (opts.dropReturn) return recurse(rest);
      if (ctx.loops.length > 0) {
        const frame = ctx.loops[ctx.loops.length - 1];
        if (frame.ret) return [`${indent}${frame.ret(head.value)}`];
        ctx.diags.push(
          warning("Haskell backend: `return` from inside a loop that also accumulates has no Haskell form — it was dropped, so the loop runs to completion."),
        );
        return [`${indent}${frame.recur()}`];
      }
      if (rest.length > 0) {
        ctx.diags.push(warning("Haskell backend: statements after `return` are unreachable and were dropped."));
      }
      return [`${indent}return ${head.value && opts.returns ? emitExpr(head.value, ctx, APP_PREC + 1) : "()"}`];

    case "Break": {
      const frame = ctx.loops[ctx.loops.length - 1];
      if (frame) return [`${indent}${frame.exit()}`];
      ctx.diags.push(warning("Haskell backend: `break` outside a loop was dropped."));
      return [`${indent}return ()`];
    }

    case "Continue": {
      const frame = ctx.loops[ctx.loops.length - 1];
      if (frame) return [`${indent}${frame.recur()}`];
      ctx.diags.push(warning("Haskell backend: `continue` outside a loop was dropped."));
      return [`${indent}return ()`];
    }

    case "RawStmt":
      lines.push(`${indent}-- TODO: ${head.text}`);
      break;
  }

  return [...lines, ...recurse(rest)];
}

function assignLines(s: Stmt & { tag: "Assign" }, indent: string, ctx: Ctx): string[] {
  const compound = s.op !== "=" ? s.op.slice(0, -1) : null;
  const valueExpr: Expr = compound
    ? { tag: "Binary", op: compound, left: s.target, right: s.value }
    : s.value;

  if (s.target.tag === "Identifier") {
    if (ctx.badGlobals.has(s.target.name)) {
      ctx.diags.push(
        warning(`Haskell backend: '${s.target.name}' is a global — Haskell has no mutable top-level binding, so this write was dropped.`),
      );
      return [];
    }
    // The value is read against the OLD bindings, then the name is rebound.
    const text = emitTop(valueExpr, ctx);
    return [`${indent}let ${bind(ctx, s.target.name)} = ${text}`];
  }

  if (s.target.tag === "Index") {
    const base = rootName(s.target);
    if (!base || s.target.array.tag !== "Identifier") {
      ctx.diags.push(
        warning("Haskell backend: only a one-dimensional element assignment can be rebuilt as a list update."),
      );
      return [];
    }
    // Lists are immutable: write by rebuilding. O(n) where C is O(1), but right.
    const list = emitExpr(s.target.array, ctx, APP_PREC + 1);
    const idx = emitExpr(s.target.index, ctx, APP_PREC + 1);
    const value = emitExpr(valueExpr, ctx, 0);
    return [
      `${indent}let ${bind(ctx, base)} = take ${idx} ${list} ++ [${value}] ++ drop (${idx} + 1) ${list}`,
    ];
  }

  ctx.diags.push(warning("Haskell backend: assignment to a non-assignable target was dropped."));
  return [];
}

function callLines(e: Expr, indent: string, ctx: Ctx): string[] {
  if (e.tag !== "Call") {
    ctx.diags.push(warning("Haskell backend: an expression statement with no effect was dropped."));
    return [];
  }
  const fmt = e.args[0]?.tag === "Literal" && e.args[0].kind === "string" ? e.args[0].value : null;

  if (e.callee === "scanf" && fmt && e.args.length > 1) {
    // C's scanf reads whitespace-separated tokens from one stream; `readLn`
    // reads a whole line. With more than one target they are not the same.
    const convs = parseFormat(fmt).filter((p) => p.conv !== undefined);
    if (e.args.length > 2) {
      ctx.diags.push(
        warning("Haskell backend: scanf with several targets became one `readLn` per line — C reads whitespace-separated tokens instead."),
      );
    }
    const out: string[] = [];
    e.args.slice(1).forEach((a, k) => {
      const base = rootName(a);
      if (!base) {
        ctx.diags.push(warning("Haskell backend: scanf target could not be rebound — the read was dropped."));
        return;
      }
      const conv = convs[k]?.conv ?? "d";
      const read = /[s]/.test(conv) ? "getLine" : "readLn";
      out.push(`${indent}${bind(ctx, base)} <- ${read}`);
    });
    return out;
  }

  if (IO_CALLS.has(e.callee) || ctx.ioFns.has(e.callee)) {
    return [`${indent}${emitCallExpr(e, ctx, 0)}`];
  }
  // A pure call whose result C throws away.
  return [`${indent}let _ = ${emitCallExpr(e, ctx, 0)}`];
}

function ifLines(
  s: Stmt & { tag: "If" },
  indent: string,
  ctx: Ctx,
  opts: DoOpts,
  exhaustive: boolean,
): string[] {
  const cond = boolOperand(s.cond, ctx, 0);
  const live = accumulatorsOf([s]);
  const inLoop = ctx.loops.length > 0;
  const i1 = indent + INDENT;
  const i2 = i1 + INDENT;

  const branch = (ss: Stmt[], tail: ((indent: string) => string[]) | null): string[] => {
    const snap = snapshot(ctx);
    const body = emitDo(ss, i2, ctx, { ...opts, tail });
    restore(ctx, snap);
    return closeDo(body, i2);
  };

  if (live.length === 0) {
    if (!exhaustive) {
      ctx.needs.add("when");
      return [`${indent}when (${cond}) $ do`, ...branch(s.then, null)];
    }
    return [
      `${indent}if ${cond}`,
      `${i1}then do`,
      ...branch(s.then, opts.tail),
      `${i1}else do`,
      ...branch(s.otherwise ?? [], opts.tail),
    ];
  }

  if (terminates(s.then, inLoop) || terminates(s.otherwise ?? [], inLoop)) {
    // One branch leaves the loop or the function and the other assigns: the
    // two need different result types out of the same `if`, and nothing here
    // can give them that.
    ctx.diags.push(
      warning("Haskell backend: a branch that both assigns and leaves early (break/continue/return) has no Haskell form — the early exit was dropped."),
    );
  }

  // A branch that assigns must hand the new values back out of the `if`:
  // nothing in Haskell can reach past it to change a binding.
  const yieldValues = (ind: string): string[] => [`${ind}return ${tupleOf(live.map((x) => cur(ctx, x)))}`];
  const thenLines = branch(s.then, yieldValues);
  const elseLines = branch(s.otherwise ?? [], yieldValues);
  const results = live.map((x) => bind(ctx, x));

  return [
    `${indent}${tupleOf(results)} <- if ${cond}`,
    `${i1}then do`,
    ...thenLines,
    `${i1}else do`,
    ...elseLines,
  ];
}

/* ------------------------------------------------------------------- loops -- */

function loopLines(s: LoopStmt, indent: string, ctx: Ctx, opts: DoOpts): string[] {
  const accs = accumulatorsOf(s.body);
  const body = s.body;

  // STRATEGY 1a — a fold, for a range that only accumulates.
  if (s.tag === "ForRange") {
    const fold = tryFold(s, ctx);
    if (fold) return [`${indent}let ${bind(ctx, fold.target)} = ${fold.text}`];

    // STRATEGY 1b — `forM_`, for a range that only does I/O.
    if (
      accs.length === 0 &&
      !hasJump(body, "Break") &&
      !hasJump(body, "Continue") &&
      !hasJump(body, "Return")
    ) {
      ctx.needs.add("forM_");
      const snap = snapshot(ctx);
      const v = bind(ctx, s.varName);
      const inner = emitDo(body, indent + INDENT, ctx, { ...opts, tail: null });
      restore(ctx, snap);
      return [
        `${indent}forM_ ${rangeLiteral(s, ctx)} $ \\${v} -> do`,
        ...closeDo(inner, indent + INDENT),
      ];
    }
  }

  // STRATEGY 2 — a tail-recursive helper threading the accumulators.
  return recursiveLoop(s, accs, indent, ctx, opts);
}

function recursiveLoop(s: LoopStmt, accs: string[], indent: string, ctx: Ctx, opts: DoOpts): string[] {
  const step = s.tag === "ForRange" && s.step.tag === "Literal" ? Number(s.step.value) : 1;
  const counter = s.tag === "ForRange" ? s.varName : null;
  // The counter is just another accumulator, and it goes first so the call
  // reads like a loop.
  const params = counter && !accs.includes(counter) ? [counter, ...accs] : accs;

  if (s.tag === "ForC" && s.update && hasJump(s.body, "Continue")) {
    ctx.diags.push(
      warning("Haskell backend: `continue` in this for-loop skips the update — the loop may not terminate."),
    );
  }

  const seeds = params.map((n) =>
    n === counter && s.tag === "ForRange" ? emitExpr(s.start, ctx, APP_PREC + 1) : cur(ctx, n),
  );

  const snap = snapshot(ctx);
  const go = fresh(ctx, "go");
  const paramNames = params.map((n) => {
    const p = fresh(ctx, n);
    ctx.renames.set(n, p);
    return p;
  });

  const advance = (): string[] =>
    params.map((n) => {
      if (n !== counter) return cur(ctx, n);
      const c = cur(ctx, n);
      return step >= 0 ? `(${c} + ${step})` : `(${c} - ${Math.abs(step)})`;
    });

  // `exit` is for a `break`, which leaves with whatever the body has done so
  // far. The loop's own `else` is different: the test failed, so the values are
  // the ones the helper was called with. Reading `ctx.renames` there would
  // name bindings that only exist inside the body.
  const exitExpr = () => `return ${tupleOf(params.map((n) => cur(ctx, n)))}`;
  const exitEntry = () => `return ${tupleOf(paramNames)}`;
  const recurExpr = () => `${go} ${advance().join(" ")}`.trim();

  const frame: LoopFrame = { recur: recurExpr, exit: exitExpr, ret: null };
  ctx.loops.push(frame);

  const i1 = indent + INDENT;
  const i2 = i1 + INDENT;
  const i3 = i2 + INDENT;
  const lines: string[] = [];
  const sig = `${i1}${go}${paramNames.length ? " " + paramNames.join(" ") : ""} =`;

  if (s.tag === "DoWhile") {
    // The body runs before the test, so there is no guard at the top.
    lines.push(`${indent}let`, `${sig} do`);
    const inner = emitDo(s.body, i2, ctx, {
      ...opts,
      tail: (ind) => [
        `${ind}if ${boolOperand(s.cond, ctx, 0)}`,
        `${ind}${INDENT}then ${recurExpr()}`,
        `${ind}${INDENT}else ${exitExpr()}`,
      ],
    });
    lines.push(...closeDo(inner, i2));
  } else {
    const test =
      s.tag === "ForRange"
        ? rangeTest(s, counter!, step, ctx)
        : s.tag === "While"
          ? boolOperand(s.cond, ctx, 0)
          : s.tag === "ForC" && s.cond
            ? boolOperand(s.cond, ctx, 0)
            : "True";
    lines.push(`${indent}let`, `${sig}`, `${i2}if ${test}`, `${i3}then do`);
    const bodyStmts = s.tag === "ForC" && s.update ? [...s.body, s.update] : s.body;
    const inner = emitDo(bodyStmts, i3 + INDENT, ctx, {
      ...opts,
      tail: (ind) => [`${ind}${recurExpr()}`],
    });
    lines.push(...closeDo(inner, i3 + INDENT));
    lines.push(`${i3}else ${exitEntry()}`);
  }

  ctx.loops.pop();
  restore(ctx, snap);

  const results = params.map((n) => bind(ctx, n));
  lines.push(`${indent}${tupleOf(results)} <- ${go}${seeds.length ? " " + seeds.join(" ") : ""}`);
  return lines;
}

function rangeTest(s: Stmt & { tag: "ForRange" }, counter: string, step: number, ctx: Ctx): string {
  const cmp = step > 0 ? (s.inclusive ? "<=" : "<") : s.inclusive ? ">=" : ">";
  return `${cur(ctx, counter)} ${cmp} ${emitExpr(s.end, ctx, HS_PRECEDENCE["<"] + 1)}`;
}

/* ------------------------------------------------------------- pure emission -- */

/** A pure block, as one expression. Multi-line, already indented. */
function emitPure(stmts: Stmt[], indent: string, ctx: Ctx, result: IRType): string {
  if (stmts.length === 0) {
    // Running off the end of a loop body is another iteration, not a value.
    const frame = ctx.loops[ctx.loops.length - 1];
    return indent + (frame ? frame.recur() : defaultFor(result));
  }

  const head = stmts[0];
  const rest = stmts.slice(1);
  const inLoop = ctx.loops.length > 0;

  if (head.tag === "ForC" && head.init) {
    return emitPure([head.init, { ...head, init: undefined }, ...rest], indent, ctx, result);
  }

  if (head.tag === "VarDecl") {
    const init = head.init ? emitTop(head.init, ctx) : defaultFor(head.type);
    return `${indent}let ${bind(ctx, head.name)} = ${init} in\n${emitPure(rest, indent, ctx, result)}`;
  }

  if (head.tag === "Return") {
    const frame = ctx.loops[ctx.loops.length - 1];
    if (frame?.ret) return `${indent}${frame.ret(head.value)}`;
    if (frame) {
      ctx.diags.push(
        warning("Haskell backend: `return` from inside a loop that also accumulates has no Haskell form — it was dropped, so the loop runs to completion."),
      );
      return `${indent}${frame.recur()}`;
    }
    if (rest.length > 0) {
      ctx.diags.push(warning("Haskell backend: statements after `return` are unreachable and were dropped."));
    }
    return indent + (head.value ? emitTop(head.value, ctx) : "()");
  }

  if (head.tag === "Break") {
    const frame = ctx.loops[ctx.loops.length - 1];
    if (frame) return `${indent}${frame.exit()}`;
    ctx.diags.push(warning("Haskell backend: `break` outside a loop was dropped."));
    return emitPure(rest, indent, ctx, result);
  }

  if (head.tag === "Continue") {
    const frame = ctx.loops[ctx.loops.length - 1];
    if (frame) return `${indent}${frame.recur()}`;
    ctx.diags.push(warning("Haskell backend: `continue` outside a loop was dropped."));
    return emitPure(rest, indent, ctx, result);
  }

  if (head.tag === "If" && terminates(head.then, inLoop)) {
    const parts: string[] = [];
    let tail: Stmt[] = [...(head.otherwise ?? []), ...rest];
    const snapOuter = snapshot(ctx);
    const thenText = emitPure(head.then, indent + INDENT, ctx, result);
    restore(ctx, snapOuter);
    parts.push(`${indent}if ${boolOperand(head.cond, ctx, 0)}`);
    parts.push(`${indent}${INDENT}then ${thenText.trim()}`);
    while (tail.length === 1 && tail[0].tag === "If" && terminates(tail[0].then, inLoop)) {
      const chained = tail[0];
      const snap = snapshot(ctx);
      const t = emitPure(chained.then, indent + INDENT, ctx, result);
      restore(ctx, snap);
      parts.push(`${indent}${INDENT}else if ${boolOperand(chained.cond, ctx, 0)}`);
      parts.push(`${indent}${INDENT}then ${t.trim()}`);
      tail = [...(chained.otherwise ?? [])];
    }
    const elseText = emitPure(tail, indent + INDENT, ctx, result);
    parts.push(`${indent}${INDENT}else ${elseText.trim()}`);
    // A short chain reads better folded back onto one line.
    const oneLine = parts.map((p) => p.trim()).join(" ");
    if (!oneLine.includes("\n") && oneLine.length + indent.length <= 92) return indent + oneLine;
    return parts.join("\n");
  }

  if (head.tag === "Assign") {
    const compound = head.op !== "=" ? head.op.slice(0, -1) : null;
    const valueExpr: Expr = compound
      ? { tag: "Binary", op: compound, left: head.target, right: head.value }
      : head.value;
    if (head.target.tag === "Identifier") {
      const text = emitTop(valueExpr, ctx);
      return `${indent}let ${bind(ctx, head.target.name)} = ${text} in\n${emitPure(rest, indent, ctx, result)}`;
    }
    if (head.target.tag === "Index" && head.target.array.tag === "Identifier") {
      const base = rootName(head.target)!;
      const list = emitExpr(head.target.array, ctx, APP_PREC + 1);
      const idx = emitExpr(head.target.index, ctx, APP_PREC + 1);
      const value = emitExpr(valueExpr, ctx, 0);
      return `${indent}let ${bind(ctx, base)} = take ${idx} ${list} ++ [${value}] ++ drop (${idx} + 1) ${list} in\n${emitPure(rest, indent, ctx, result)}`;
    }
    ctx.diags.push(warning("Haskell backend: assignment to a non-assignable target was dropped."));
    return emitPure(rest, indent, ctx, result);
  }

  if (head.tag === "ExprStmt") {
    ctx.diags.push(
      warning("Haskell backend: a call in a pure function cannot have an effect — the statement was dropped."),
    );
    return emitPure(rest, indent, ctx, result);
  }

  if (head.tag === "If") {
    // Neither branch leaves, so it is an assignment merge, not control flow.
    return pureIfMerge(head, rest, indent, ctx, result);
  }

  if (isLoop(head)) {
    return pureLoop(head, rest, indent, ctx, result);
  }

  if (head.tag === "RawStmt") {
    return `${indent}-- TODO: ${head.text}\n${emitPure(rest, indent, ctx, result)}`;
  }

  return emitPure(rest, indent, ctx, result);
}

function pureIfMerge(s: Stmt & { tag: "If" }, rest: Stmt[], indent: string, ctx: Ctx, result: IRType): string {
  const live = accumulatorsOf([s]);
  if (live.length === 0) {
    ctx.diags.push(
      warning("Haskell backend: an `if` in a pure function that assigns nothing has no effect — it was dropped."),
    );
    return emitPure(rest, indent, ctx, result);
  }

  const snap = snapshot(ctx);
  const thenVals = pureBranchValues(s.then, live, ctx);
  restore(ctx, snap);
  const elseVals = pureBranchValues(s.otherwise ?? [], live, ctx);
  restore(ctx, snap);
  const results = live.map((n) => bind(ctx, n));

  return [
    `${indent}let ${tupleOf(results)} = if ${boolOperand(s.cond, ctx, 0)} then ${thenVals} else ${elseVals} in`,
    emitPure(rest, indent, ctx, result),
  ].join("\n");
}

/** A branch's effect on `live`, as one expression with its bindings inlined. */
function pureBranchValues(stmts: Stmt[], live: string[], ctx: Ctx): string {
  const prefix: string[] = [];
  for (const s of stmts) {
    if (s.tag === "Assign" && s.target.tag === "Identifier") {
      const compound = s.op !== "=" ? s.op.slice(0, -1) : null;
      const valueExpr: Expr = compound
        ? { tag: "Binary", op: compound, left: s.target, right: s.value }
        : s.value;
      const text = emitExpr(valueExpr, ctx, 0);
      prefix.push(`let ${bind(ctx, s.target.name)} = ${text} in `);
      continue;
    }
    if (s.tag === "VarDecl") {
      const init = s.init ? emitExpr(s.init, ctx, 0) : defaultFor(s.type);
      prefix.push(`let ${bind(ctx, s.name)} = ${init} in `);
      continue;
    }
    ctx.diags.push(
      warning(`Haskell backend: '${s.tag}' inside a merging \`if\` in a pure function could not be expressed and was dropped.`),
    );
  }
  const values = tupleOf(live.map((x) => cur(ctx, x)));
  if (prefix.length === 0) return values;
  return `(${prefix.join("")}${values})`;
}

/**
 * `then`/`else` with a body that may span lines. Haskell's layout means the
 * body has to be indented deeper than the binding it belongs to, so a
 * multi-line body goes on its own lines rather than after the keyword.
 */
function keywordBody(keyword: string, indent: string, body: string): string[] {
  const trimmed = body.replace(/\s+$/, "");
  if (!trimmed.includes("\n")) return [`${indent}${keyword} ${trimmed.trim()}`];
  return [`${indent}${keyword}`, trimmed];
}

function pureLoop(s: LoopStmt, rest: Stmt[], indent: string, ctx: Ctx, result: IRType): string {
  const accs = accumulatorsOf(s.body);
  const returns = hasJump(s.body, "Return");

  // STRATEGY 1 — a fold, when the range only accumulates.
  if (s.tag === "ForRange" && !returns) {
    const fold = tryFold(s, ctx);
    if (fold) {
      return `${indent}let ${bind(ctx, fold.target)} = ${fold.text} in\n${emitPure(rest, indent, ctx, result)}`;
    }
  }

  if (accs.length === 0 && !returns) {
    ctx.diags.push(
      warning("Haskell backend: a loop in a pure function that neither accumulates nor returns has no effect — it was dropped."),
    );
    return emitPure(rest, indent, ctx, result);
  }

  // STRATEGY 2b — the loop IS the function's tail: `go` has the function's own
  // result type, so a `return` inside the loop is just that value. This is the
  // `for (…) if (a[i] == t) return i;  return -1;` shape, which is everywhere
  // in C and would otherwise have to be warned about.
  if (returns && accs.length === 0) {
    return pureSearchLoop(s, rest, indent, ctx, result);
  }

  if (returns) {
    ctx.diags.push(
      warning("Haskell backend: this loop both accumulates and returns early; the early returns were dropped, so it runs to completion."),
    );
  }
  return pureAccumulatorLoop(s, accs, rest, indent, ctx, result);
}

function pureSearchLoop(s: LoopStmt, rest: Stmt[], indent: string, ctx: Ctx, result: IRType): string {
  const step = s.tag === "ForRange" && s.step.tag === "Literal" ? Number(s.step.value) : 1;
  const counter = s.tag === "ForRange" ? s.varName : null;

  // Leaving the loop normally means running whatever came after it — computed
  // before the frame is pushed, so it is not mistaken for another iteration.
  const exitText = emitPure(rest, indent, ctx, result).trim();

  const snap = snapshot(ctx);
  const go = fresh(ctx, "go");
  const param = counter ? fresh(ctx, counter) : null;
  if (counter && param) ctx.renames.set(counter, param);

  const advance = () => {
    if (!counter) return "";
    const c = cur(ctx, counter);
    return step >= 0 ? ` (${c} + ${step})` : ` (${c} - ${Math.abs(step)})`;
  };

  ctx.loops.push({
    recur: () => `${go}${advance()}`,
    exit: () => exitText,
    ret: (value) => (value ? emitExpr(value, ctx, 0) : "()"),
  });

  const i1 = indent + INDENT;
  const i2 = i1 + INDENT;
  const i3 = i2 + INDENT;
  const test =
    s.tag === "ForRange"
      ? rangeTest(s, counter!, step, ctx)
      : s.tag === "While" || s.tag === "DoWhile"
        ? boolOperand(s.cond, ctx, 0)
        : s.tag === "ForC" && s.cond
          ? boolOperand(s.cond, ctx, 0)
          : "True";
  const bodyStmts = s.tag === "ForC" && s.update ? [...s.body, s.update] : s.body;
  const inner = emitPure(bodyStmts, i3 + INDENT, ctx, result);

  ctx.loops.pop();
  restore(ctx, snap);

  const seed = counter && s.tag === "ForRange" ? ` ${emitExpr(s.start, ctx, APP_PREC + 1)}` : "";
  return [
    `${indent}let`,
    `${i1}${go}${param ? " " + param : ""} =`,
    `${i2}if ${test}`,
    ...keywordBody("then", i3, inner),
    `${i3}else ${exitText}`,
    `${indent}in ${go}${seed}`,
  ].join("\n");
}

function pureAccumulatorLoop(
  s: LoopStmt,
  accs: string[],
  rest: Stmt[],
  indent: string,
  ctx: Ctx,
  result: IRType,
): string {
  const step = s.tag === "ForRange" && s.step.tag === "Literal" ? Number(s.step.value) : 1;
  const counter = s.tag === "ForRange" ? s.varName : null;
  const params = counter && !accs.includes(counter) ? [counter, ...accs] : accs;

  const seeds = params.map((x) =>
    x === counter && s.tag === "ForRange" ? emitExpr(s.start, ctx, APP_PREC + 1) : cur(ctx, x),
  );

  const snap = snapshot(ctx);
  const go = fresh(ctx, "go");
  const paramNames = params.map((x) => {
    const pn = fresh(ctx, x);
    ctx.renames.set(x, pn);
    return pn;
  });

  const advance = () =>
    params.map((x) => {
      const c = cur(ctx, x);
      if (x !== counter) return /^[A-Za-z_][A-Za-z0-9_']*$/.test(c) ? c : `(${c})`;
      return step >= 0 ? `(${c} + ${step})` : `(${c} - ${Math.abs(step)})`;
    });
  const recurExpr = () => `${go} ${advance().join(" ")}`.trim();
  // `break` leaves with the body's values so far; the loop's own `else` leaves
  // with the values the helper was called with.
  const exitExpr = () => tupleOf(params.map((x) => cur(ctx, x)));
  const exitEntry = () => tupleOf(paramNames);

  ctx.loops.push({ recur: recurExpr, exit: exitExpr, ret: null });

  const i1 = indent + INDENT;
  const i2 = i1 + INDENT;
  const i3 = i2 + INDENT;
  const helper: string[] = [];
  const sig = `${i1}${go}${paramNames.length ? " " + paramNames.join(" ") : ""} =`;

  if (s.tag === "DoWhile") {
    // The body runs before the test, so the decision comes after it.
    const inner = emitPure(s.body, i2, ctx, T.Void);
    helper.push(sig, inner, `${i2}if ${boolOperand(s.cond, ctx, 0)} then ${recurExpr()} else ${exitExpr()}`);
  } else {
    const test =
      s.tag === "ForRange"
        ? rangeTest(s, counter!, step, ctx)
        : s.tag === "While"
          ? boolOperand(s.cond, ctx, 0)
          : s.tag === "ForC" && s.cond
            ? boolOperand(s.cond, ctx, 0)
            : "True";
    const bodyStmts = s.tag === "ForC" && s.update ? [...s.body, s.update] : s.body;
    const inner = emitPure(bodyStmts, i3 + INDENT, ctx, T.Void);
    helper.push(sig, `${i2}if ${test}`, ...keywordBody("then", i3, inner), `${i3}else ${exitEntry()}`);
  }

  ctx.loops.pop();
  restore(ctx, snap);

  const results = params.map((x) => bind(ctx, x));
  return [
    `${indent}let`,
    ...helper,
    `${i1}${tupleOf(results)} = ${go}${seeds.length ? " " + seeds.join(" ") : ""}`,
    `${indent}in`,
    emitPure(rest, indent, ctx, result),
  ].join("\n");
}

/* -------------------------------------------------------------- pure tail -- */

/**
 * A pure body whose statements all fall through without a `return` has no
 * value to produce — C would be undefined there too.
 */
function pureBodyText(fn: FunctionDecl, ctx: Ctx): string {
  return emitPure(fn.body, INDENT, ctx, fn.returnType);
}

/* ----------------------------------------------------------- emit function -- */

function emitFunction(
  fn: FunctionDecl,
  out: string[],
  ctx: Ctx,
  io: boolean,
): void {
  const name = fn.isEntry ? "main" : sanitize(fn.name);
  const params = fn.params.map((p: Param) => {
    const hs = bind(ctx, p.name);
    return hs;
  });

  const sig = signature(fn, name, io, ctx);
  if (sig) out.push(sig);
  else {
    ctx.diags.push(
      warning(`Haskell backend: '${fn.name}' has a type the IR could not pin down, so no signature was emitted — GHC will have to infer it.`),
    );
  }

  const head = `${name}${params.length ? " " + params.join(" ") : ""}`;

  if (io) {
    const body = emitDo(fn.body, INDENT, ctx, {
      tail: null,
      dropReturn: !!fn.isEntry,
      returns: fn.returnType.tag !== "Void",
    });
    out.push(`${head} = do`);
    out.push(...closeDo(body, INDENT));
  } else {
    const body = pureBodyText(fn, ctx);
    if (!body.includes("\n")) out.push(`${head} = ${body.trim()}`);
    else out.push(`${head} =`, body);
  }
  out.push("");
}

function signature(fn: FunctionDecl, name: string, io: boolean, ctx: Ctx): string | null {
  const params = fn.params.map((p) => sigType(ctx.env.get(p.name) ?? p.type));
  const ret = sigType(fn.isEntry ? T.Void : fn.returnType);
  if (params.some((p) => p === null) || ret === null) return null;
  const result = io ? `IO ${ret}` : ret;
  return `${name} :: ${[...params, result].join(" -> ")}`;
}

/* ------------------------------------------------------------------ imports -- */

function importLines(needs: Set<string>): string[] {
  const lines: string[] = [];
  const monad: string[] = [];
  if (needs.has("forM_")) monad.push("forM_");
  if (needs.has("when")) monad.push("when");
  if (monad.length) lines.push(`import Control.Monad (${monad.join(", ")})`);
  if (needs.has("bits")) lines.push("import Data.Bits ((.&.), (.|.), complement, shiftL, shiftR, xor)");
  if (needs.has("char")) lines.push("import Data.Char (chr)");
  if (needs.has("fixed")) lines.push("import Data.Fixed (mod')");
  if (needs.has("foldl")) lines.push("import Data.List (foldl')");
  if (needs.has("printf")) lines.push("import Text.Printf (printf)");
  return lines;
}

/* ------------------------------------------------------------------- export -- */

export const haskellBackend: Backend = {
  id: "haskell",
  emit(ir: Module): EmitResult {
    const diags: Diagnostic[] = [];
    const ioFns = classifyIO(ir);

    const globalTypes: TypeEnv = new Map();
    for (const top of ir.body) {
      if (top.tag === "GlobalVar") globalTypes.set(top.name, top.type);
    }

    // A global the program writes to has no Haskell counterpart at all: there
    // is no mutable top-level binding. Find them before anything is emitted so
    // every read and write can be flagged where it happens.
    const writtenGlobals = new Set<string>();
    for (const top of ir.body) {
      if (top.tag === "FunctionDecl") collectMutated(top.body, writtenGlobals);
    }
    const badGlobals = new Set([...writtenGlobals].filter((n) => globalTypes.has(n)));

    const needs = new Set<string>();
    const body: string[] = [];

    for (const top of ir.body) {
      if (top.tag === "GlobalVar") {
        const ctx: Ctx = {
          env: globalTypes,
          renames: new Map(),
          used: new Set(),
          diags,
          counter: { n: 0 },
          needs,
          ioFns,
          loops: [],
          badGlobals: new Set(),
        };
        const t = sigType(top.type);
        const hs = sanitize(top.name);
        if (t) body.push(`${hs} :: ${t}`);
        body.push(`${hs} = ${top.init ? emitExpr(top.init, ctx, 0) : defaultFor(top.type)}`);
        body.push("");
        continue;
      }

      const env: TypeEnv = new Map(globalTypes);
      top.params.forEach((p) => env.set(p.name, p.type));
      collectTypes(top.body, env);
      upgradeArrayParams(top.body, env);

      const ctx: Ctx = {
        env,
        renames: new Map(),
        used: new Set([...globalTypes.keys()].map(sanitize)),
        diags,
        counter: { n: 0 },
        needs,
        ioFns,
        loops: [],
        badGlobals,
      };
      emitFunction(top, body, ctx, top.isEntry || ioFns.has(top.name));
    }

    const imports = importLines(needs);
    const all = [...imports, ...(imports.length ? [""] : []), ...body];
    const code = all.join("\n").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n");
    return {
      code: (code.trim() ? code.trim() : "-- (nothing to translate)") + "\n",
      diagnostics: diags,
    };
  },
};
