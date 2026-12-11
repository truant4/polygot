/**
 * JAVASCRIPT BACKEND  —  IR Module  ─▶  JavaScript source
 * =====================================================================
 * C and JavaScript share braces, semicolons and almost every operator, and
 * that is precisely the trap: the syntax lines up so well that every real
 * difference is a semantic one, invisible in a side-by-side diff. The four
 * that this file exists to handle:
 *
 *  1. `/` is FLOAT division. `int c = a / b` truncates in C and does not in
 *     JavaScript, so an integral `/` has to become `Math.trunc(a / b)` —
 *     and `/=` on integers has to be expanded to `x = Math.trunc(x / y)`,
 *     because there is no truncating compound assignment. `isIntegral` reads
 *     the IR's types to decide which divisions those are. Anything it cannot
 *     PROVE integral keeps true division: turning a float division into a
 *     truncating one is the worse of the two mistakes.
 *
 *  2. `printf` writes no newline of its own and `console.log` always adds
 *     one. A format ending in `\n` becomes `console.log` with that `\n`
 *     removed; every other format becomes `process.stdout.write`, which is
 *     uglier and actually correct.
 *
 *  3. There is no `scanf`. Node's stdin is asynchronous and line-oriented, so
 *     there is nothing to synthesise at expression level that would read
 *     anything. The call is emitted as a marked TODO plus a warning instead
 *     of a plausible-looking read that silently yields nothing.
 *
 *  4. `main` flattens to the top level, so `return` has nowhere to go — it is
 *     a SyntaxError outside a function. Returns in the entry point are
 *     dropped, and a return that was NOT in tail position earns a warning,
 *     since dropping it changes control flow.
 *
 * Parentheses are re-derived from `JS_PRECEDENCE`. That table happens to
 * agree with C's on every operator the IR can carry today, but the derivation
 * is still done against JavaScript's own table: the day the IR grows `**`
 * (whose left operand may not be unary) or `??` (which may not be mixed with
 * `||` unparenthesised), borrowing C's table would start emitting syntax
 * errors rather than merely wrong answers.
 *
 * The TypeScript backend drives this same emitter through `TypeStyle`, the
 * one seam where an annotation may appear. JavaScript passes `null` and emits
 * none. Nothing about TypeScript's type *syntax* lives here — that knowledge
 * belongs in typescript.ts, next to the id that owns it.
 */
import type { Backend, EmitResult } from "../core/pipeline";
import type { Expr, FunctionDecl, IRType, Module, Param, Stmt } from "../core/ir";
import { T } from "../core/ir";
import { warning, type Diagnostic } from "../core/diagnostics";

const INDENT = "  ";

/* ------------------------------------------------------------ type style -- */

/** Collects a diagnostic without the caller holding the array. */
export type Note = (message: string) => void;

/**
 * The only place a type annotation can enter the output. A `string` return is
 * spliced in verbatim, so an empty one means "emit nothing" — which is how
 * JavaScript gets JavaScript out of a shared emitter.
 */
export interface TypeStyle {
  /** e.g. `": number"` for `let x: number = 0;`. */
  varAnnotation(type: IRType, hasInit: boolean, note: Note): string;
  /** e.g. `": number"` for `function f(a: number)`. */
  paramAnnotation(type: IRType, note: Note): string;
  /** e.g. `": void"` for `function f(): void`. */
  returnAnnotation(type: IRType, note: Note): string;
  /** e.g. `"<number>"` for `new Array<number>(n)`. */
  arrayAllocType(element: IRType): string;
}

/* ------------------------------------------------------------- defaults -- */

/** JS value for a C declaration with no initializer (`int n;` → `let n = 0;`). */
function defaultFor(type: IRType): string {
  switch (type.tag) {
    case "Int":
    case "Float":
    case "Double":
      return "0";
    case "Bool":
      return "false";
    case "Char":
    case "String":
      return '""';
    case "Array":
      return "[]";
    default:
      return "null";
  }
}

/* ----------------------------------------------------------- precedence -- */

/** JavaScript's binding power, loosest first. Derived from JS, not from C. */
const JS_PRECEDENCE: Record<string, number> = {
  "||": 3, "&&": 4,
  "|": 5, "^": 6, "&": 7,
  "==": 8, "!=": 8, "===": 8, "!==": 8,
  "<": 9, "<=": 9, ">": 9, ">=": 9,
  "<<": 10, ">>": 10, ">>>": 10,
  "+": 11, "-": 11,
  "*": 12, "/": 12, "%": 12,
  "u-": 14, "u+": 14, "u~": 14, "u!": 14, "u++": 14, "u--": 14,
  postfix: 15,
};

const TERNARY_PREC = 2;
const ATOM_PREC = 99;

/* ------------------------------------------------------- type inference -- */

/**
 * Name → type, built per function from params and declarations, plus a
 * module-wide table of function return types. It exists for one job: proving
 * both operands of a `/` integral so `Math.trunc` can be wrapped around it.
 * The function table is what makes `half(n) / 2` provable rather than a guess.
 */
type TypeEnv = Map<string, IRType>;

interface Types {
  env: TypeEnv;
  fns: Map<string, IRType>;
}

/** Return types of the C library calls this backend knows how to render. */
const INTRINSIC_RETURNS: Record<string, IRType> = {
  strlen: T.Int,
  abs: T.Int,
  fabs: T.Double,
  sqrt: T.Double,
  pow: T.Double,
  floor: T.Double,
  ceil: T.Double,
  round: T.Double,
};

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

/**
 * `Char` counts as integral for ARITHMETIC — C's `char` is a small integer and
 * `c / 2` must truncate. It does NOT count as a number for `%c`, because this
 * backend renders a Char value as a one-character string. The two questions
 * look like one and are not, so `allowChar` keeps them apart.
 */
const integralTag = (t: IRType | undefined, allowChar: boolean): boolean =>
  t?.tag === "Int" || (allowChar && t?.tag === "Char");

export function isIntegral(e: Expr, tv: Types, allowChar = true): boolean {
  switch (e.tag) {
    case "Literal":
      return e.kind === "int" || (allowChar && e.kind === "char");
    case "Identifier":
      return integralTag(tv.env.get(e.name), allowChar);
    case "Index": {
      const arr = e.array.tag === "Identifier" ? tv.env.get(e.array.name) : undefined;
      return arr?.tag === "Array" && integralTag(arr.element, allowChar);
    }
    case "Cast":
      return integralTag(e.to, allowChar);
    case "Call":
      return integralTag(tv.fns.get(e.callee) ?? INTRINSIC_RETURNS[e.callee], allowChar);
    case "Unary":
      return ["-", "+", "~", "++", "--"].includes(e.op) && isIntegral(e.operand, tv, allowChar);
    case "Conditional":
      // Both arms integral means the value is integral whichever way it goes.
      return isIntegral(e.then, tv, allowChar) && isIntegral(e.otherwise, tv, allowChar);
    case "Binary":
      return (
        ["+", "-", "*", "/", "%", "&", "|", "^", "<<", ">>"].includes(e.op) &&
        isIntegral(e.left, tv, allowChar) &&
        isIntegral(e.right, tv, allowChar)
      );
    default:
      return false;
  }
}

/* ------------------------------------------------------------- context -- */

interface Ctx extends Types {
  diags: Diagnostic[];
  style: TypeStyle | null;
  /** Warnings that describe the whole module, not one site, fire once. */
  noted: Set<string>;
}

function noteOnce(ctx: Ctx, message: string): void {
  if (ctx.noted.has(message)) return;
  ctx.noted.add(message);
  ctx.diags.push(warning(message));
}

const noteFor = (ctx: Ctx): Note => (message: string) => noteOnce(ctx, message);

const varAnnotation = (ctx: Ctx, type: IRType, hasInit: boolean): string =>
  ctx.style ? ctx.style.varAnnotation(type, hasInit, noteFor(ctx)) : "";

/* --------------------------------------------------------- expressions -- */

/** `min` is the precedence the surrounding context requires; below it, parenthesise. */
function emitExpr(e: Expr, ctx: Ctx, min = 0): string {
  const wrap = (text: string, prec: number) => (prec < min ? `(${text})` : text);

  switch (e.tag) {
    case "Literal":
      if (e.kind === "bool") return e.value;
      // C's 'a' is a one-element string in JS; see the Char note in the report.
      if (e.kind === "char") return `"${e.value.slice(1, -1)}"`;
      return e.value;

    case "Identifier":
      return e.name === "NULL" ? "null" : e.name;

    case "Binary": {
      const prec = JS_PRECEDENCE[e.op] ?? ATOM_PREC;
      if (e.op === "/" && isIntegral(e.left, ctx) && isIntegral(e.right, ctx)) {
        // The one operator that has to change to keep C's answer.
        return `Math.trunc(${emitExpr(e.left, ctx, prec)} / ${emitExpr(e.right, ctx, prec + 1)})`;
      }
      // Left-associative: the right operand needs one more to stay grouped.
      const text = `${emitExpr(e.left, ctx, prec)} ${e.op} ${emitExpr(e.right, ctx, prec + 1)}`;
      return wrap(text, prec);
    }

    case "Unary": {
      if (!e.prefix) {
        // JS has postfix ++/-- as an expression, so unlike Python nothing is lost.
        return wrap(`${emitExpr(e.operand, ctx, ATOM_PREC)}${e.op}`, JS_PRECEDENCE.postfix);
      }
      const prec = JS_PRECEDENCE["u" + e.op] ?? ATOM_PREC;
      return wrap(`${e.op}${emitExpr(e.operand, ctx, prec)}`, prec);
    }

    case "Index":
      return `${emitExpr(e.array, ctx, ATOM_PREC)}[${emitExpr(e.index, ctx, 0)}]`;

    case "Conditional":
      // Right-associative in JS, so only the condition needs the extra level.
      return wrap(
        `${emitExpr(e.cond, ctx, TERNARY_PREC + 1)} ? ${emitExpr(e.then, ctx, TERNARY_PREC)} : ${emitExpr(e.otherwise, ctx, TERNARY_PREC)}`,
        TERNARY_PREC,
      );

    case "ArrayAlloc": {
      if (!e.size) return "[]";
      const tArg = ctx.style ? ctx.style.arrayAllocType(e.element) : "";
      return `new Array${tArg}(${emitExpr(e.size, ctx, 0)}).fill(${defaultFor(e.element)})`;
    }

    case "Cast":
      switch (e.to.tag) {
        case "Int":
        case "Char":
          // C's cast-to-int truncates toward zero; Math.trunc is the only
          // JS primitive that does the same for negatives (not Math.floor).
          return `Math.trunc(${emitExpr(e.expr, ctx, 0)})`;
        case "Bool":
          return `Boolean(${emitExpr(e.expr, ctx, 0)})`;
        default:
          // Every JS number is already a double, and a pointer cast says
          // nothing a managed target can act on. The cast's only remaining
          // job — keeping a surrounding `/` a TRUE division — is done by
          // isIntegral reading this node, not the text it emitted.
          return emitExpr(e.expr, ctx, min);
      }

    case "Call":
      return emitCallExpr(e, ctx);

    case "RawExpr":
      return e.text;
  }
}

/* --------------------------------------------------------- printf/scanf -- */

/** Index of the conversion character of the `%` spec starting at `start`. */
function endOfSpec(s: string, start: number): number {
  let j = start + 1;
  while (j < s.length && /[-+ 0#']/.test(s[j])) j++;
  while (j < s.length && /[0-9*]/.test(s[j])) j++;
  if (s[j] === ".") {
    j++;
    while (j < s.length && /[0-9*]/.test(s[j])) j++;
  }
  while (j < s.length && /[hlLqjzt]/.test(s[j])) j++;
  return j;
}

/**
 * `printf("%d items\n", n)` → `` console.log(`${n} items`) ``.
 *
 * Two output strings are built in the same pass: a template-literal body
 * (backtick, `$` escaped) and a plain double-quoted body. Which one is used
 * depends on whether anything was substituted — a format with no specs reads
 * far better as `console.log("done")` than as a template literal.
 */
function emitPrintf(fmt: string, argExprs: Expr[], ctx: Ctx): string {
  const inner = fmt.slice(1, -1); // drop the surrounding quotes
  let tpl = "";
  let plain = "";
  let argIndex = 0;
  let substituted = false;

  // `%c` takes an int in C and prints the character with that code. A Char
  // value reaches JS as a one-character string, which interpolates correctly
  // on its own; an integral one has to be converted or it prints the number.
  const argText = (e: Expr | undefined, conv: string): string => {
    if (!e) return "";
    if (conv === "c" && isIntegral(e, ctx, false)) return `String.fromCharCode(${emitExpr(e, ctx, 0)})`;
    return emitExpr(e, ctx, 0);
  };

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];

    if (ch === "\\") {
      // C's escapes are a subset of JS's; pass the pair through untouched.
      const pair = ch + (inner[i + 1] ?? "");
      tpl += pair;
      plain += pair;
      i++;
      continue;
    }
    if (ch !== "%") {
      tpl += ch === "`" ? "\\`" : ch === "$" ? "\\$" : ch;
      plain += ch;
      continue;
    }
    if (inner[i + 1] === "%") {
      tpl += "%";
      plain += "%";
      i++;
      continue;
    }

    const j = endOfSpec(inner, i);
    tpl += `\${${argText(argExprs[argIndex], inner[j] ?? "")}}`;
    argIndex++;
    substituted = true;
    i = j;
  }

  let newline = false;
  if (tpl.endsWith("\\n")) {
    tpl = tpl.slice(0, -2);
    plain = plain.slice(0, -2);
    newline = true;
  }

  // console.log appends a newline; process.stdout.write does not. Picking by
  // the format's own trailing \n is the only way to keep printf's spacing.
  const call = newline ? "console.log" : "process.stdout.write";

  if (!substituted) return `${call}("${plain}")`;

  // `printf("%d\n", x)` reads better as console.log(x) than as a template.
  const sole = tpl.match(/^\$\{([^{}]*)\}$/);
  if (sole && newline) return `console.log(${sole[1]})`;

  return `${call}(\`${tpl}\`)`;
}

/**
 * There is no synchronous, format-directed stdin read in JavaScript. Emitting
 * a comment keeps the gap visible; emitting `0` would make the program look
 * like it read something.
 */
function scanfTodo(e: Expr & { tag: "Call" }, ctx: Ctx, targets: string[]): string[] {
  ctx.diags.push(
    warning(
      `JavaScript backend: scanf has no equivalent — reading ${targets.join(", ") || "input"} is left as a TODO.`,
    ),
  );
  return [
    `// TODO(polyglot): scanf(${[...e.args.slice(0, 1).map((a) => emitExpr(a, ctx, 0)), ...targets].join(", ")})`,
    `//   JavaScript has no format-directed stdin read. Use node:readline (async)`,
    `//   or fs.readFileSync(0, "utf8") and parse ${targets.join(", ") || "the input"} yourself.`,
  ];
}

/* ------------------------------------------------------------ intrinsics -- */

/** Calls that are statements in their own right — they may emit several lines. */
function emitCallStmt(e: Expr & { tag: "Call" }, ctx: Ctx): string[] {
  const fmtLiteral =
    e.args[0]?.tag === "Literal" && e.args[0].kind === "string" ? e.args[0].value : null;

  if (e.callee === "printf" && fmtLiteral) {
    return [emitPrintf(fmtLiteral, e.args.slice(1), ctx) + ";"];
  }
  if (e.callee === "scanf") {
    return scanfTodo(e, ctx, e.args.slice(1).map((a) => emitExpr(a, ctx, ATOM_PREC)));
  }
  if (e.callee === "free") {
    // As a statement there is nothing left to say; `null;` would be dead code.
    noteOnce(ctx, "JavaScript backend: 'free' dropped — JavaScript manages memory.");
    return [];
  }
  const text = emitCallExpr(e, ctx);
  return text ? [text + ";"] : [];
}

/** Calls used for their value. */
function emitCallExpr(e: Expr & { tag: "Call" }, ctx: Ctx): string {
  const args = e.args.map((a) => emitExpr(a, ctx, 0));

  switch (e.callee) {
    case "puts":
      return `console.log(${args[0] ?? ""})`;
    case "printf":
      // A non-literal format cannot be re-expressed as a template literal,
      // and JS has no runtime printf. Say so rather than guess.
      noteOnce(
        ctx,
        "JavaScript backend: printf with a non-literal format string — the specifiers are not applied.",
      );
      return `console.log(${args.join(", ")})`;
    case "scanf":
      noteOnce(ctx, "JavaScript backend: scanf used for its value has no equivalent; emitted null.");
      return "null";
    case "strlen":
      return `${emitExpr(e.args[0] ?? { tag: "RawExpr", text: '""' }, ctx, ATOM_PREC)}.length`;
    case "abs":
    case "fabs":
      return `Math.abs(${args[0] ?? ""})`;
    case "sqrt":
      return `Math.sqrt(${args[0] ?? ""})`;
    case "floor":
      return `Math.floor(${args[0] ?? ""})`;
    case "ceil":
      return `Math.ceil(${args[0] ?? ""})`;
    case "round":
      return `Math.round(${args[0] ?? ""})`;
    case "pow":
      // Math.pow rather than `**`, whose left operand may not be unary —
      // `-2 ** 2` is a SyntaxError, and emitting one is worse than verbosity.
      return `Math.pow(${args[0] ?? ""}, ${args[1] ?? ""})`;
    case "exit":
      return `process.exit(${args[0] ?? "0"})`;
    case "malloc":
    case "calloc":
    case "free":
      noteOnce(ctx, `JavaScript backend: '${e.callee}' dropped — JavaScript manages memory.`);
      return "null";
    default:
      return `${e.callee}(${args.join(", ")})`;
  }
}

/* --------------------------------------------------------- statements -- */

/** `x = v` / `x += v`, without the terminating `;` so for-headers can reuse it. */
function assignText(s: Stmt & { tag: "Assign" }, ctx: Ctx): string {
  const target = emitExpr(s.target, ctx, ATOM_PREC);
  // There is no truncating `/=`, so an integral one has to be expanded.
  if (s.op === "/=" && isIntegral(s.target, ctx) && isIntegral(s.value, ctx)) {
    return `${target} = Math.trunc(${target} / ${emitExpr(s.value, ctx, JS_PRECEDENCE["/"] + 1)})`;
  }
  return `${target} ${s.op} ${emitExpr(s.value, ctx, 0)}`;
}

/** `let x = 0` / `i++` with no `;` — for-headers only. Null when impossible. */
function inlineStmt(s: Stmt, ctx: Ctx): string | null {
  switch (s.tag) {
    case "VarDecl":
      return `let ${s.name}${varAnnotation(ctx, s.type, true)} = ${
        s.init ? emitExpr(s.init, ctx, 0) : defaultFor(s.type)
      }`;
    case "Assign":
      return assignText(s, ctx);
    case "ExprStmt": {
      if (s.expr.tag === "Call" && (s.expr.callee === "printf" || s.expr.callee === "scanf")) {
        return null; // may need more than one line
      }
      const text = emitExpr(s.expr, ctx, 0);
      return text ? text : null;
    }
    default:
      return null;
  }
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

/** Statements of a block, braces supplied by the caller. */
function emitBody(stmts: Stmt[], indent: string, out: string[], ctx: Ctx, dropReturn: boolean): void {
  for (const s of stmts) emitStmt(s, indent, out, ctx, dropReturn);
}

function emitStmt(s: Stmt, indent: string, out: string[], ctx: Ctx, dropReturn: boolean): void {
  const inner = indent + INDENT;

  switch (s.tag) {
    case "VarDecl":
      out.push(
        `${indent}let ${s.name}${varAnnotation(ctx, s.type, s.init !== undefined)} = ${
          s.init ? emitExpr(s.init, ctx, 0) : defaultFor(s.type)
        };`,
      );
      break;

    case "Assign":
      out.push(`${indent}${assignText(s, ctx)};`);
      break;

    case "ExprStmt":
      if (s.expr.tag === "Call") {
        for (const line of emitCallStmt(s.expr, ctx)) out.push(indent + line);
      } else {
        const text = emitExpr(s.expr, ctx, 0);
        if (text) out.push(`${indent}${text};`);
      }
      break;

    case "If": {
      out.push(`${indent}if (${emitExpr(s.cond, ctx, 0)}) {`);
      emitBody(s.then, inner, out, ctx, dropReturn);
      let otherwise = s.otherwise;
      // `else { if … }` collapses into `else if` for as long as the chain runs.
      while (otherwise && otherwise.length === 1 && otherwise[0].tag === "If") {
        const chained = otherwise[0];
        out.push(`${indent}} else if (${emitExpr(chained.cond, ctx, 0)}) {`);
        emitBody(chained.then, inner, out, ctx, dropReturn);
        otherwise = chained.otherwise;
      }
      if (otherwise && otherwise.length > 0) {
        out.push(`${indent}} else {`);
        emitBody(otherwise, inner, out, ctx, dropReturn);
      }
      out.push(`${indent}}`);
      break;
    }

    case "While":
      out.push(`${indent}while (${emitExpr(s.cond, ctx, 0)}) {`);
      emitBody(s.body, inner, out, ctx, dropReturn);
      out.push(`${indent}}`);
      break;

    case "DoWhile":
      // JS has a real do-while, so the condition survives verbatim.
      out.push(`${indent}do {`);
      emitBody(s.body, inner, out, ctx, dropReturn);
      out.push(`${indent}} while (${emitExpr(s.cond, ctx, 0)});`);
      break;

    case "ForRange": {
      const step = s.step.tag === "Literal" ? Number(s.step.value) : 1;
      const cmp = step > 0 ? (s.inclusive ? "<=" : "<") : s.inclusive ? ">=" : ">";
      const update =
        step === 1 ? `${s.varName}++`
        : step === -1 ? `${s.varName}--`
        : step > 0 ? `${s.varName} += ${step}`
        : `${s.varName} -= ${-step}`;
      // No bound shifting: unlike Python's half-open range(), `<=` says
      // "inclusive" directly, so the end expression is emitted untouched.
      out.push(
        `${indent}for (let ${s.varName}${varAnnotation(ctx, T.Int, true)} = ${emitExpr(s.start, ctx, 0)}; ` +
          `${s.varName} ${cmp} ${emitExpr(s.end, ctx, JS_PRECEDENCE[cmp] + 1)}; ${update}) {`,
      );
      emitBody(s.body, inner, out, ctx, dropReturn);
      out.push(`${indent}}`);
      break;
    }

    case "ForC": {
      const init = s.init ? inlineStmt(s.init, ctx) : "";
      const update = s.update ? inlineStmt(s.update, ctx) : "";
      const cond = s.cond ? emitExpr(s.cond, ctx, 0) : "";

      if (init !== null && update !== null) {
        out.push(`${indent}for (${init}; ${cond}; ${update}) {`);
        emitBody(s.body, inner, out, ctx, dropReturn);
        out.push(`${indent}}`);
        break;
      }
      // An init or update that needs more than one line can't live in the
      // header. Desugaring moves the update to the end of the body, where a
      // `continue` would skip it — exactly the bug that makes a loop hang.
      if (s.init) emitStmt(s.init, indent, out, ctx, dropReturn);
      out.push(`${indent}while (${cond || "true"}) {`);
      emitBody(s.body, inner, out, ctx, dropReturn);
      if (s.update) emitStmt(s.update, inner, out, ctx, dropReturn);
      out.push(`${indent}}`);
      if (s.update && containsContinue(s.body)) {
        ctx.diags.push(
          warning("JavaScript backend: `continue` in this for-loop skips the update — the loop may not terminate."),
        );
      }
      break;
    }

    case "Return":
      if (!dropReturn) {
        out.push(`${indent}${s.value ? `return ${emitExpr(s.value, ctx, 0)};` : "return;"}`);
        break;
      }
      // Top-level code cannot return. Leaving a marker keeps the lost exit
      // path visible in the source, not only in the diagnostics.
      out.push(
        `${indent}// polyglot: dropped \`${s.value ? `return ${emitExpr(s.value, ctx, 0)}` : "return"}\` — top-level code cannot return.`,
      );
      break;

    case "Break":
      out.push(`${indent}break;`);
      break;

    case "Continue":
      out.push(`${indent}continue;`);
      break;

    case "RawStmt":
      out.push(`${indent}// TODO: ${s.text}`); // visibly flags what's unmodeled
      break;
  }
}

/* ----------------------------------------------------------- functions -- */

/** True when a `Return` sits anywhere other than the tail of the body. */
function hasNonTailReturn(body: Stmt[]): boolean {
  const anywhere = (stmts: Stmt[]): boolean =>
    stmts.some((s) => {
      switch (s.tag) {
        case "Return":
          return true;
        case "If":
          return anywhere(s.then) || anywhere(s.otherwise ?? []);
        case "While":
        case "DoWhile":
        case "ForRange":
        case "ForC":
          return anywhere(s.body);
        default:
          return false;
      }
    });

  const last = body[body.length - 1];
  return anywhere(body.slice(0, -1)) || (last !== undefined && last.tag !== "Return" && anywhere([last]));
}

function emitFunction(fn: FunctionDecl, out: string[], ctx: Ctx): void {
  const env: TypeEnv = new Map(ctx.env);
  fn.params.forEach((p: Param) => env.set(p.name, p.type));
  collectTypes(fn.body, env);
  const local: Ctx = { ...ctx, env };

  if (fn.isEntry) {
    // `return` is a SyntaxError outside a function, so top-level code can't
    // keep it. A tail return is pure noise; anything earlier was control flow.
    if (hasNonTailReturn(fn.body)) {
      local.diags.push(
        warning(
          "JavaScript backend: an early `return` in main was dropped — top-level code cannot return, so that exit path is gone.",
        ),
      );
    }
    const body =
      fn.body.length > 0 && fn.body[fn.body.length - 1].tag === "Return"
        ? fn.body.slice(0, -1) // a trailing `return 0;` is pure noise here
        : fn.body;
    emitBody(body, "", out, local, true);
    return;
  }

  const note = noteFor(local);
  const params = fn.params
    .map((p) => `${p.name}${local.style ? local.style.paramAnnotation(p.type, note) : ""}`)
    .join(", ");
  const ret = local.style ? local.style.returnAnnotation(fn.returnType, note) : "";
  out.push(`function ${fn.name}(${params})${ret} {`);
  emitBody(fn.body, INDENT, out, local, false);
  out.push("}");
}

/* -------------------------------------------------------------- driver -- */

/**
 * The shared ECMAScript emitter. `style` is `null` for JavaScript and supplied
 * by typescript.ts, which owns every decision about how a type is spelled.
 */
export function emitEcmaScript(ir: Module, style: TypeStyle | null): EmitResult {
  const out: string[] = [];
  const diags: Diagnostic[] = [];

  const globals: TypeEnv = new Map();
  const fns = new Map<string, IRType>();
  for (const top of ir.body) {
    if (top.tag === "GlobalVar") globals.set(top.name, top.type);
    else fns.set(top.name, top.returnType);
  }

  const ctx: Ctx = { env: globals, fns, diags, style, noted: new Set() };

  let prevWasFunction = false;
  ir.body.forEach((top, i) => {
    if (i > 0 && (prevWasFunction || top.tag === "FunctionDecl")) out.push("");
    if (top.tag === "FunctionDecl") {
      emitFunction(top, out, ctx);
      prevWasFunction = true;
    } else {
      out.push(
        `let ${top.name}${varAnnotation(ctx, top.type, top.init !== undefined)} = ${
          top.init ? emitExpr(top.init, ctx, 0) : defaultFor(top.type)
        };`,
      );
      prevWasFunction = false;
    }
  });

  const code = out.join("\n").replace(/[ \t]+$/gm, "").replace(/\n+$/, "");
  return { code: (code.trim() ? code : "// (nothing to translate)") + "\n", diagnostics: diags };
}

/* -------------------------------------------------------------- export -- */

export const javascriptBackend: Backend = {
  id: "javascript",
  emit: (ir: Module): EmitResult => emitEcmaScript(ir, null),
};
