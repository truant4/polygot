/**
 * PYTHON BACKEND  —  IR Module  ─▶  Python source
 * =====================================================================
 * Three jobs that are specifically Python's, and all three live here rather
 * than in any frontend:
 *
 *  1. Indentation. An `indent` string is passed down on every recursion into
 *     a block; an empty block becomes `pass`.
 *
 *  2. Parenthesisation. The frontend threw C's parentheses away when it built
 *     the tree, so they're re-derived from PYTHON's precedence table — which
 *     is not C's. C binds `&` looser than `==`; Python binds it tighter, so
 *     `a & b == c` means different things in the two languages. Emitting from
 *     the tree against Python's own table is what keeps the meaning.
 *
 *  3. The intrinsic table: how a neutral `Call` renders. `printf` becoming an
 *     f-string is a Python fact, so the IR keeps `Call{callee:"printf"}` and
 *     the decision happens down here.
 *
 * Integer division gets special treatment — see `isIntegral`.
 */
import type { Backend, EmitResult } from "../core/pipeline";
import type { Expr, FunctionDecl, IRType, Module, Param, Stmt } from "../core/ir";
import { warning, type Diagnostic } from "../core/diagnostics";

const INDENT = "    ";

/** Python value for a C declaration with no initializer (`int n;` → `n = 0`). */
function defaultFor(type: IRType): string {
  switch (type.tag) {
    case "Int":
      return "0";
    case "Float":
    case "Double":
      return "0.0";
    case "Bool":
      return "False";
    case "Char":
      return "''";
    case "String":
      return '""';
    case "Array":
      return "[]";
    default:
      return "None";
  }
}

/* ------------------------------------------------------------ precedence -- */

/** Python's binding power, loosest first. Deliberately not C's table. */
const PY_PRECEDENCE: Record<string, number> = {
  "or": 1, "and": 2, "not": 3,
  "==": 4, "!=": 4, "<": 4, "<=": 4, ">": 4, ">=": 4,
  "|": 5, "^": 6, "&": 7,
  "<<": 8, ">>": 8,
  "+": 9, "-": 9,
  "*": 10, "/": 10, "//": 10, "%": 10,
  "u-": 11, "u+": 11, "u~": 11,
};

const TERNARY_PREC = 0;
const ATOM_PREC = 99;

const C_TO_PY_BINARY: Record<string, string> = { "&&": "and", "||": "or" };

/* -------------------------------------------------------- type inference -- */

/**
 * A local name → type map, built per function from declarations and params.
 * It exists for one reason: C's `/` on two integers truncates and Python's
 * does not, so `7 / 2` is 3 in C and 3.5 in Python. Knowing both operands are
 * integral is what lets this emit `//` instead of silently changing the
 * program's answers. Anything it can't prove integral stays `/`.
 */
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

/* --------------------------------------------------------- emit expression -- */

function binaryOp(e: Expr & { tag: "Binary" }, env: TypeEnv): string {
  if (C_TO_PY_BINARY[e.op]) return C_TO_PY_BINARY[e.op];
  // The one case where the operator itself has to change to keep the meaning.
  if (e.op === "/" && isIntegral(e.left, env) && isIntegral(e.right, env)) return "//";
  return e.op;
}

interface Ctx {
  env: TypeEnv;
  diags: Diagnostic[];
}

/** `min` is the precedence the surrounding context requires; below it, parenthesise. */
function emitExpr(e: Expr, ctx: Ctx, min = 0): string {
  const wrap = (text: string, prec: number) => (prec < min ? `(${text})` : text);

  switch (e.tag) {
    case "Literal":
      if (e.kind === "bool") return e.value === "true" ? "True" : "False";
      if (e.kind === "char") return `"${e.value.slice(1, -1)}"`; // C 'a' → Python "a"
      return e.value;

    case "Identifier":
      return e.name === "NULL" ? "None" : e.name;

    case "Binary": {
      const op = binaryOp(e, ctx.env);
      const prec = PY_PRECEDENCE[op] ?? ATOM_PREC;
      // Left-associative: the right operand needs one more to stay grouped.
      const text = `${emitExpr(e.left, ctx, prec)} ${op} ${emitExpr(e.right, ctx, prec + 1)}`;
      return wrap(text, prec);
    }

    case "Unary": {
      if (!e.prefix) {
        // A postfix ++/-- used as a value has no Python equivalent; the
        // frontend turns the statement form into `+= 1`, so reaching here
        // means it was used for its value.
        ctx.diags.push(warning(`Python backend: '${e.op}' used as a value has no Python form.`));
        return emitExpr(e.operand, ctx, min);
      }
      if (e.op === "!") {
        const prec = PY_PRECEDENCE["not"];
        return wrap(`not ${emitExpr(e.operand, ctx, prec)}`, prec);
      }
      if (e.op === "++" || e.op === "--") {
        ctx.diags.push(warning(`Python backend: prefix '${e.op}' has no Python form.`));
        return emitExpr(e.operand, ctx, min);
      }
      const prec = PY_PRECEDENCE["u" + e.op] ?? ATOM_PREC;
      return wrap(`${e.op}${emitExpr(e.operand, ctx, prec)}`, prec);
    }

    case "Index":
      return `${emitExpr(e.array, ctx, ATOM_PREC)}[${emitExpr(e.index, ctx, 0)}]`;

    case "Conditional":
      return wrap(
        `${emitExpr(e.then, ctx, TERNARY_PREC + 1)} if ${emitExpr(e.cond, ctx, TERNARY_PREC + 1)} else ${emitExpr(e.otherwise, ctx, TERNARY_PREC)}`,
        TERNARY_PREC,
      );

    case "ArrayAlloc":
      return e.size
        ? `[${defaultFor(e.element)}] * ${emitExpr(e.size, ctx, PY_PRECEDENCE["*"] + 1)}`
        : "[]";

    case "Cast": {
      // C's cast-to-int truncates toward zero, and so does Python's int().
      const fn =
        e.to.tag === "Int" || e.to.tag === "Char" ? "int"
        : e.to.tag === "Float" || e.to.tag === "Double" ? "float"
        : e.to.tag === "Bool" ? "bool"
        : null;
      return fn ? `${fn}(${emitExpr(e.expr, ctx, 0)})` : emitExpr(e.expr, ctx, min);
    }

    case "Call":
      return emitCallExpr(e, ctx);

    case "RawExpr":
      return e.text;
  }
}

/* -------------------------------------------------------------- intrinsics -- */

/**
 * `printf("%d items\n", n)` → `print(f"{n} items")`.
 * Walks the format string, turning each conversion spec into `{expr}` and
 * escaping Python's own braces. A trailing newline is dropped because
 * `print` adds one.
 */
function formatToFString(fmt: string, args: string[]): string {
  const inner = fmt.slice(1, -1); // drop the surrounding quotes
  let body = "";
  let argIndex = 0;
  let substituted = false;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];

    if (ch === "\\") {
      body += ch + (inner[i + 1] ?? "");
      i++;
      continue;
    }
    if (ch === "{" || ch === "}") {
      body += ch + ch; // f-string escaping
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

    // Skip flags, width, precision and length modifiers to the conversion char.
    let j = i + 1;
    while (j < inner.length && /[-+ 0#]/.test(inner[j])) j++;
    while (j < inner.length && /[0-9*]/.test(inner[j])) j++;
    if (inner[j] === ".") {
      j++;
      while (j < inner.length && /[0-9*]/.test(inner[j])) j++;
    }
    while (j < inner.length && /[hlLqjzt]/.test(inner[j])) j++;

    body += `{${args[argIndex] ?? ""}}`;
    argIndex++;
    substituted = true;
    i = j;
  }

  if (body.endsWith("\\n")) body = body.slice(0, -2);

  // `printf("%d\n", x)` reads better as `print(x)` than `print(f"{x}")`.
  const only = body.match(/^\{([^{}]*)\}$/);
  if (only) return `print(${only[1]})`;
  return substituted ? `print(f"${body}")` : `print("${body}")`;
}

/** `scanf("%d %s", &a, &b)` → the matching `input()` reads. */
function scanfLines(fmt: string, targets: string[]): string[] {
  const specs = fmt.slice(1, -1).match(/%[-+ 0#]*[0-9]*(?:\.[0-9]+)?[hlLqjzt]*([a-zA-Z])/g) ?? [];
  const typeOf = (spec: string | undefined): "int" | "float" | "str" => {
    const c = spec?.slice(-1) ?? "d";
    if (/[fgeEG]/.test(c)) return "float";
    if (/[diuxXo]/.test(c)) return "int";
    return "str";
  };

  if (targets.length === 1) {
    const t = typeOf(specs[0]);
    return [t === "str" ? `${targets[0]} = input()` : `${targets[0]} = ${t}(input())`];
  }

  const types = targets.map((_, k) => typeOf(specs[k]));
  if (types.every((t) => t === "int")) {
    return [`${targets.join(", ")} = map(int, input().split())`];
  }
  const lines = ["_in = input().split()"];
  targets.forEach((name, k) => {
    lines.push(`${name} = ${types[k] === "str" ? `_in[${k}]` : `${types[k]}(_in[${k}])`}`);
  });
  return lines;
}

/** Calls that are statements in their own right (they may emit several lines). */
function emitCallStmt(e: Expr & { tag: "Call" }, ctx: Ctx): string[] {
  const fmtLiteral = e.args[0]?.tag === "Literal" && e.args[0].kind === "string" ? e.args[0].value : null;

  if (e.callee === "printf" && fmtLiteral) {
    return [formatToFString(fmtLiteral, e.args.slice(1).map((a) => emitExpr(a, ctx, 0)))];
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
      return `print(${args[0] ?? ""})`;
    case "printf":
      // No literal format (a variable) — keep it honest rather than guess.
      return `print(${args.join(", ")})`;
    case "strlen":
      return `len(${args[0] ?? ""})`;
    case "abs":
    case "fabs":
      return `abs(${args[0] ?? ""})`;
    case "sqrt":
      return `math.sqrt(${args[0] ?? ""})`;
    case "pow":
      return `(${args[0] ?? ""} ** ${args[1] ?? ""})`;
    case "malloc":
    case "calloc":
    case "free":
      ctx.diags.push(warning(`Python backend: '${e.callee}' dropped — Python manages memory.`));
      return "None";
    default:
      return `${e.callee}(${args.join(", ")})`;
  }
}

/* ---------------------------------------------------------- emit statement -- */

function emitBlock(stmts: Stmt[], indent: string, out: string[], ctx: Ctx, dropReturn: boolean): void {
  if (stmts.length === 0) {
    out.push(indent + "pass");
    return;
  }
  const before = out.length;
  for (const s of stmts) emitStmt(s, indent, out, ctx, dropReturn);
  if (out.length === before) out.push(indent + "pass"); // everything was dropped
}

/** Constant-fold `end ± 1` for an inclusive range so we emit 6, not `5 + 1`. */
function shiftBound(end: Expr, by: number, ctx: Ctx): string {
  if (end.tag === "Literal" && end.kind === "int" && /^-?\d+$/.test(end.value)) {
    return String(Number(end.value) + by);
  }
  const text = emitExpr(end, ctx, PY_PRECEDENCE["+"]);
  return by > 0 ? `${text} + ${by}` : `${text} - ${Math.abs(by)}`;
}

/** Every identifier mentioned in an expression. */
function namesIn(e: Expr, into: Set<string> = new Set()): Set<string> {
  switch (e.tag) {
    case "Identifier":
      into.add(e.name);
      break;
    case "Binary":
      namesIn(e.left, into);
      namesIn(e.right, into);
      break;
    case "Unary":
      namesIn(e.operand, into);
      break;
    case "Cast":
      namesIn(e.expr, into);
      break;
    case "Conditional":
      namesIn(e.cond, into);
      namesIn(e.then, into);
      namesIn(e.otherwise, into);
      break;
    case "Index":
      namesIn(e.array, into);
      namesIn(e.index, into);
      break;
    case "Call":
      for (const a of e.args) namesIn(a, into);
      break;
    case "ArrayAlloc":
      if (e.size) namesIn(e.size, into);
      break;
    default:
      break;
  }
  return into;
}

/**
 * Names the statements assign to, nested loops included. Used to decide whether
 * a `range()` is safe: `range(n)` reads `n` once, where C's `i < n` re-tests it
 * every iteration, so a body that writes `n` changes the trip count.
 */
function mutatedNames(stmts: Stmt[], into: Set<string> = new Set()): Set<string> {
  for (const s of stmts) {
    switch (s.tag) {
      case "Assign":
        if (s.target.tag === "Identifier") into.add(s.target.name);
        else namesIn(s.target, into);
        break;
      case "ExprStmt":
        if (s.expr.tag === "Unary" && (s.expr.op === "++" || s.expr.op === "--")) {
          namesIn(s.expr.operand, into);
        }
        break;
      case "If":
        mutatedNames(s.then, into);
        mutatedNames(s.otherwise ?? [], into);
        break;
      case "While":
      case "DoWhile":
      case "ForRange":
        mutatedNames(s.body, into);
        break;
      case "ForC":
        if (s.init) mutatedNames([s.init], into);
        if (s.update) mutatedNames([s.update], into);
        mutatedNames(s.body, into);
        break;
      default:
        break;
    }
  }
  return into;
}

function containsContinue(stmts: Stmt[]): boolean {
  return stmts.some((s) => {
    switch (s.tag) {
      case "Continue":
        return true;
      case "If":
        return containsContinue(s.then) || containsContinue(s.otherwise ?? []);
      default:
        return false; // a nested loop's `continue` belongs to that loop
    }
  });
}

function emitStmt(s: Stmt, indent: string, out: string[], ctx: Ctx, dropReturn: boolean): void {
  const inner = indent + INDENT;

  switch (s.tag) {
    case "VarDecl":
      out.push(indent + `${s.name} = ${s.init ? emitExpr(s.init, ctx, 0) : defaultFor(s.type)}`);
      break;

    case "Assign":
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
      out.push(indent + `if ${emitExpr(s.cond, ctx, 0)}:`);
      emitBlock(s.then, inner, out, ctx, dropReturn);
      let otherwise = s.otherwise;
      // `else { if … }` collapses into `elif` for as long as the chain runs.
      while (otherwise && otherwise.length === 1 && otherwise[0].tag === "If") {
        const chained = otherwise[0];
        out.push(indent + `elif ${emitExpr(chained.cond, ctx, 0)}:`);
        emitBlock(chained.then, inner, out, ctx, dropReturn);
        otherwise = chained.otherwise;
      }
      if (otherwise && otherwise.length > 0) {
        out.push(indent + "else:");
        emitBlock(otherwise, inner, out, ctx, dropReturn);
      }
      break;
    }

    case "While":
      out.push(indent + `while ${emitExpr(s.cond, ctx, 0)}:`);
      emitBlock(s.body, inner, out, ctx, dropReturn);
      break;

    case "DoWhile":
      // Python has no do-while: run the body, then break when the condition
      // fails. The condition is preserved rather than dropped.
      out.push(indent + "while True:");
      emitBlock(s.body, inner, out, ctx, dropReturn);
      out.push(inner + `if not ${emitExpr(s.cond, ctx, PY_PRECEDENCE["not"])}:`);
      out.push(inner + INDENT + "break");
      break;

    case "ForRange": {
      const step = s.step.tag === "Literal" ? Number(s.step.value) : 1;
      const start = emitExpr(s.start, ctx, 0);
      const end = s.inclusive ? shiftBound(s.end, step > 0 ? 1 : -1, ctx) : emitExpr(s.end, ctx, 0);

      // `range()` freezes the bound; C re-evaluates `i < n` on every pass. When
      // the body writes a name the bound depends on, the two disagree on the
      // trip count, so drop to a `while`, which re-tests exactly as C does.
      const boundNames = namesIn(s.end, namesIn(s.step));
      const written = mutatedNames(s.body);
      if ([...boundNames].some((n) => written.has(n))) {
        const cmp = step > 0 ? (s.inclusive ? "<=" : "<") : s.inclusive ? ">=" : ">";
        out.push(indent + `${s.varName} = ${start}`);
        out.push(indent + `while ${s.varName} ${cmp} ${emitExpr(s.end, ctx, 0)}:`);
        emitBlock(s.body, inner, out, ctx, dropReturn);
        out.push(inner + (step >= 0 ? `${s.varName} += ${step}` : `${s.varName} -= ${Math.abs(step)}`));
        if (containsContinue(s.body)) {
          ctx.diags.push(
            warning(
              `Python backend: \`continue\` in the loop over '${s.varName}' skips the step, so the ` +
                `loop may not terminate. range() was unusable because the bound is mutated.`,
            ),
          );
        }
        break;
      }

      let range: string;
      if (step === 1) {
        range = start === "0" ? `range(${end})` : `range(${start}, ${end})`;
      } else {
        range = `range(${start}, ${end}, ${step})`;
      }
      out.push(indent + `for ${s.varName} in ${range}:`);
      emitBlock(s.body, inner, out, ctx, dropReturn);
      break;
    }

    case "ForC": {
      // Desugar to init + while + trailing update. `continue` would skip that
      // update and spin forever, so say so rather than emit a silent hang.
      if (s.init) emitStmt(s.init, indent, out, ctx, dropReturn);
      out.push(indent + `while ${s.cond ? emitExpr(s.cond, ctx, 0) : "True"}:`);
      const before = out.length;
      for (const st of s.body) emitStmt(st, inner, out, ctx, dropReturn);
      if (s.update) emitStmt(s.update, inner, out, ctx, dropReturn);
      if (out.length === before) out.push(inner + "pass");
      if (s.update && containsContinue(s.body)) {
        ctx.diags.push(
          warning("Python backend: `continue` in this for-loop skips the update — the loop may not terminate."),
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
      out.push(indent + "continue");
      break;

    case "RawStmt":
      out.push(indent + `# TODO: ${s.text}`); // visibly flags what's unmodeled
      break;
  }
}

/* ----------------------------------------------------------- emit function -- */

function emitFunction(fn: FunctionDecl, out: string[], diags: Diagnostic[], globals: TypeEnv): void {
  const env: TypeEnv = new Map(globals);
  fn.params.forEach((p: Param) => env.set(p.name, p.type));
  collectTypes(fn.body, env);
  const ctx: Ctx = { env, diags };

  if (fn.isEntry) {
    // main(): flatten to top level, drop its return.
    for (const st of fn.body) emitStmt(st, "", out, ctx, true);
    return;
  }

  out.push(`def ${fn.name}(${fn.params.map((p) => p.name).join(", ")}):`);
  emitBlock(fn.body, INDENT, out, ctx, false);
}

/* ------------------------------------------------------------------ export -- */

export const pythonBackend: Backend = {
  id: "python",
  emit(ir: Module): EmitResult {
    const out: string[] = [];
    const diags: Diagnostic[] = [];

    const globals: TypeEnv = new Map();
    for (const top of ir.body) {
      if (top.tag === "GlobalVar") globals.set(top.name, top.type);
    }

    for (const top of ir.body) {
      if (top.tag === "FunctionDecl") {
        emitFunction(top, out, diags, globals);
      } else {
        const ctx: Ctx = { env: globals, diags };
        out.push(`${top.name} = ${top.init ? emitExpr(top.init, ctx, 0) : defaultFor(top.type)}`);
      }
    }

    const code = out.join("\n").replace(/[ \t]+$/gm, "");
    return { code: (code.trim() ? code : "# (nothing to translate)") + "\n", diagnostics: diags };
  },
};
