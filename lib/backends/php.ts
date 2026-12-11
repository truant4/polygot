/**
 * PHP BACKEND  —  IR Module  ─▶  PHP source
 * =====================================================================
 * PHP looks like the easiest C target in the catalogue — same braces, same
 * semicolons, same operators, and `printf` is a real function with C's own
 * format syntax. Everything hard about it is somewhere else:
 *
 *  1. `/` ALWAYS produces a float, even on two ints: `7 / 2` is 3.5. C
 *     truncates. `intdiv($a, $b)` is the operation C's `/` actually means,
 *     and `/=` has no truncating form at all, so an integral `$x /= $y` has
 *     to be expanded to `$x = intdiv($x, $y)`. `isIntegral` decides from the
 *     IR's types; anything it cannot prove integral keeps `/`, because
 *     truncating a float division is the worse error of the two.
 *
 *  2. Sigils. Every variable is `$name` — including parameters, including the
 *     index inside `$a[$i]`. A missed one does not fail loudly; it becomes a
 *     bare constant reference.
 *
 *  3. Globals are NOT in scope inside a function. C's file-scope variables
 *     are visible everywhere; PHP's are visible only after a `global $x;`
 *     declaration. Each emitted function therefore opens with a `global`
 *     line naming exactly the module-level variables its body reads and that
 *     it does not shadow. Without this the function silently sees null.
 *
 *  4. `printf`'s format can usually pass straight through — but not quite.
 *     PHP has no `%i` and no length modifiers, so `%ld`, `%zu` and `%i` are
 *     rewritten; and PHP's double-quoted strings interpolate `$`, so every
 *     dollar sign in a literal has to be escaped on the way out.
 *
 *  5. The ternary is NON-ASSOCIATIVE since PHP 8 — a nested `?:` without
 *     parentheses is a fatal parse error, not a precedence subtlety. Both
 *     arms are emitted one level tighter than the operator for that reason,
 *     which is the one place this backend's parenthesisation is strictly
 *     more conservative than C's.
 *
 * The entry point is bare top-level code. `return` is legal there (it ends
 * the script) so control flow survives, but the value is not the process
 * exit status the way `main`'s is, which is the one lossy part.
 *
 * Type declarations are emitted for parameters and return types, and
 * `strict_types` deliberately is NOT: PHP's default coercive mode converts
 * int↔float at the call boundary much the way C's implicit conversions do,
 * whereas strict mode would turn a legal C call into a TypeError.
 */
import type { Backend, EmitResult } from "../core/pipeline";
import type { Expr, FunctionDecl, IRType, Module, Param, Stmt } from "../core/ir";
import { T } from "../core/ir";
import { warning, type Diagnostic } from "../core/diagnostics";

const INDENT = "    ";

/* ------------------------------------------------------------- the types -- */

/** How PHP spells an IR type, or null when it has no useful name for it. */
function phpType(type: IRType): string | null {
  switch (type.tag) {
    case "Int":
      return "int";
    case "Float":
    case "Double":
      return "float";
    case "Char":
    case "String":
      // C's `char` is a small integer, but `char *s` also arrives as Char and
      // the string case is far more common. See the report for the cost.
      return "string";
    case "Bool":
      return "bool";
    case "Void":
      return "void";
    case "Array":
      return "array"; // PHP has no element type to declare
    case "Unknown":
      return null;
  }
}

/** PHP value for a C declaration with no initializer (`int n;` → `$n = 0;`). */
function defaultFor(type: IRType): string {
  switch (type.tag) {
    case "Int":
      return "0";
    case "Float":
    case "Double":
      return "0.0"; // PHP keeps int and float apart, so this is not noise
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

/* ------------------------------------------------------------ precedence -- */

/**
 * PHP's binding power, loosest first. The ordering matches C's for every
 * operator the IR carries, with one insertion that C has no equivalent for:
 * `.` sits between the shifts and the relational operators (it moved there in
 * PHP 8; in PHP 7 it bound like `+`). It is in the table because this backend
 * emits concatenation for `puts` used as a value.
 */
const PHP_PRECEDENCE: Record<string, number> = {
  "||": 3, "&&": 4,
  "|": 5, "^": 6, "&": 7,
  "==": 8, "!=": 8, "===": 8, "!==": 8,
  "<": 9, "<=": 9, ">": 9, ">=": 9,
  ".": 10,
  "<<": 11, ">>": 11,
  "+": 12, "-": 12,
  "*": 13, "/": 13, "%": 13,
  "u!": 14,
  "u-": 15, "u+": 15, "u~": 15, "u++": 15, "u--": 15,
  cast: 15,
  postfix: 16,
};

const TERNARY_PREC = 2;
const ATOM_PREC = 99;

/* --------------------------------------------------------- type tracking -- */

type TypeEnv = Map<string, IRType>;

interface Types {
  env: TypeEnv;
  fns: Map<string, IRType>;
}

/** Return types of the C library calls this backend renders. */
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

/**
 * Proving both operands integral is what licenses `intdiv`. Deliberately
 * conservative: an unproven operand keeps true division.
 */
function isIntegral(e: Expr, tv: Types, allowChar = true): boolean {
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

/* ---------------------------------------------------------------- context -- */

interface Ctx extends Types {
  diags: Diagnostic[];
  noted: Set<string>;
}

function noteOnce(ctx: Ctx, message: string): void {
  if (ctx.noted.has(message)) return;
  ctx.noted.add(message);
  ctx.diags.push(warning(message));
}

/* ------------------------------------------------------------- literals -- */

/**
 * The body of a PHP double-quoted string. C's escapes carry over unchanged,
 * but `$` starts an interpolation in PHP and has to be escaped — otherwise
 * `printf("owed: $total\n")` quietly reads a variable that isn't there.
 */
function phpQuotedBody(inner: string): string {
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === "\\") {
      out += inner[i] + (inner[i + 1] ?? "");
      i++;
      continue;
    }
    out += inner[i] === "$" ? "\\$" : inner[i];
  }
  return out;
}

/* ----------------------------------------------------------- expressions -- */

function emitExpr(e: Expr, ctx: Ctx, min = 0): string {
  const wrap = (text: string, prec: number) => (prec < min ? `(${text})` : text);

  switch (e.tag) {
    case "Literal":
      if (e.kind === "bool") return e.value;
      // Double quotes, not C's single ones: PHP's single quotes would leave
      // `'\n'` as a literal backslash-n.
      if (e.kind === "char") return `"${phpQuotedBody(e.value.slice(1, -1))}"`;
      if (e.kind === "string") return `"${phpQuotedBody(e.value.slice(1, -1))}"`;
      return e.value;

    case "Identifier":
      // The sigil. Every IR Identifier is a variable — callee names never
      // arrive as one — so this is unconditional.
      return e.name === "NULL" ? "null" : `$${e.name}`;

    case "Binary": {
      const prec = PHP_PRECEDENCE[e.op] ?? ATOM_PREC;
      if (e.op === "/" && isIntegral(e.left, ctx) && isIntegral(e.right, ctx)) {
        // PHP's `/` on two ints yields a float; intdiv is C's truncating `/`.
        return `intdiv(${emitExpr(e.left, ctx, 0)}, ${emitExpr(e.right, ctx, 0)})`;
      }
      const text = `${emitExpr(e.left, ctx, prec)} ${e.op} ${emitExpr(e.right, ctx, prec + 1)}`;
      return wrap(text, prec);
    }

    case "Unary": {
      if (!e.prefix) {
        // PHP has postfix ++/-- as an expression, so nothing is lost here.
        return wrap(`${emitExpr(e.operand, ctx, ATOM_PREC)}${e.op}`, PHP_PRECEDENCE.postfix);
      }
      const prec = PHP_PRECEDENCE["u" + e.op] ?? ATOM_PREC;
      return wrap(`${e.op}${emitExpr(e.operand, ctx, prec)}`, prec);
    }

    case "Index":
      return `${emitExpr(e.array, ctx, ATOM_PREC)}[${emitExpr(e.index, ctx, 0)}]`;

    case "Conditional":
      // PHP 8 made `?:` non-associative: a nested ternary without parentheses
      // is a fatal error, so BOTH arms are forced one level tighter.
      return wrap(
        `${emitExpr(e.cond, ctx, TERNARY_PREC + 1)} ? ${emitExpr(e.then, ctx, TERNARY_PREC + 1)} : ${emitExpr(e.otherwise, ctx, TERNARY_PREC + 1)}`,
        TERNARY_PREC,
      );

    case "ArrayAlloc":
      return e.size
        ? `array_fill(0, ${emitExpr(e.size, ctx, 0)}, ${defaultFor(e.element)})`
        : "[]";

    case "Cast": {
      // PHP has real C-style casts, and `(int)` truncates toward zero exactly
      // as C's does. They bind at unary strength, hence the operand level.
      const op =
        e.to.tag === "Int" || e.to.tag === "Char" ? "(int)"
        : e.to.tag === "Float" || e.to.tag === "Double" ? "(float)"
        : e.to.tag === "Bool" ? "(bool)"
        : null;
      if (!op) return emitExpr(e.expr, ctx, min); // pointer cast: nothing to say
      return wrap(`${op} ${emitExpr(e.expr, ctx, PHP_PRECEDENCE.cast)}`, PHP_PRECEDENCE.cast);
    }

    case "Call":
      return emitCallExpr(e, ctx);

    case "RawExpr":
      return e.text;
  }
}

/* --------------------------------------------------------- format strings -- */

/**
 * C's format string, rewritten for PHP's `printf` family. Almost everything
 * passes through; the exceptions are what make this function necessary:
 * PHP has no `%i`, and it does not understand the `h`/`l`/`z`/`j`/`t` length
 * modifiers, so `%ld` and `%zu` would print a literal "d"/"u".
 */
function phpFormat(fmt: string, ctx: Ctx, argExprs: Expr[] = []): string {
  const inner = fmt.slice(1, -1);
  let out = "";
  let argIndex = 0;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];

    if (ch === "\\") {
      out += ch + (inner[i + 1] ?? "");
      i++;
      continue;
    }
    if (ch === "$") {
      out += "\\$";
      continue;
    }
    if (ch !== "%") {
      out += ch;
      continue;
    }
    if (inner[i + 1] === "%") {
      out += "%%";
      i++;
      continue;
    }

    let j = i + 1;
    let mods = "";
    while (j < inner.length && /[-+ 0#']/.test(inner[j])) mods += inner[j++];
    while (j < inner.length && /[0-9*]/.test(inner[j])) mods += inner[j++];
    if (inner[j] === ".") {
      mods += inner[j++];
      while (j < inner.length && /[0-9*]/.test(inner[j])) mods += inner[j++];
    }
    while (j < inner.length && /[hlLqjzt]/.test(inner[j])) j++; // dropped: PHP has none

    let conv = inner[j] ?? "";
    const arg = argExprs[argIndex++];
    if (conv === "i") conv = "d"; // PHP's printf has no %i
    if (conv === "c" && arg !== undefined && !isIntegral(arg, ctx, false)) {
      // PHP's %c, like C's, takes a character CODE. A Char value reaches PHP
      // as a one-character string, so %c would print nothing useful for it.
      conv = "s";
    }
    if (conv === "p" || conv === "n") {
      noteOnce(ctx, `PHP backend: printf '%${conv}' has no PHP equivalent — emitted '%s'.`);
      conv = "s";
    }
    if (mods.includes("*")) {
      noteOnce(ctx, "PHP backend: a '*' width/precision in printf is not supported by PHP's printf.");
    }

    out += `%${mods}${conv}`;
    i = j;
  }

  return `"${out}"`;
}

/** The same string with `%%` collapsed, for `echo`, which interprets nothing. */
const forEcho = (quoted: string): string => quoted.replace(/%%/g, "%");

/* ------------------------------------------------------------- intrinsics -- */

function emitCallStmt(e: Expr & { tag: "Call" }, ctx: Ctx): string[] {
  const fmtLiteral =
    e.args[0]?.tag === "Literal" && e.args[0].kind === "string" ? e.args[0].value : null;

  if (e.callee === "printf" && fmtLiteral) {
    const fmt = phpFormat(fmtLiteral, ctx, e.args.slice(1));
    const rest = e.args.slice(1).map((a) => emitExpr(a, ctx, 0));
    // With nothing to substitute there is no reason to invoke a formatter.
    if (rest.length === 0) return [`echo ${forEcho(fmt)};`];
    return [`printf(${[fmt, ...rest].join(", ")});`];
  }

  if (e.callee === "scanf" && fmtLiteral && e.args.length > 1) {
    // PHP's fscanf assigns through its extra arguments, so this is a genuine
    // equivalent — but it consumes exactly one LINE per call, whereas C's
    // scanf is whitespace-delimited and will read across newlines.
    noteOnce(
      ctx,
      "PHP backend: fscanf(STDIN, …) consumes one line per call; C's scanf reads across newlines, so multi-line input may not line up.",
    );
    const targets = e.args.slice(1).map((a) => emitExpr(a, ctx, ATOM_PREC));
    return [`fscanf(STDIN, ${[phpFormat(fmtLiteral, ctx), ...targets].join(", ")});`];
  }

  if (e.callee === "free") {
    // As a statement there is nothing left to say; `null;` would be dead code.
    noteOnce(ctx, "PHP backend: 'free' dropped — PHP manages memory.");
    return [];
  }

  if (e.callee === "puts" && fmtLiteral) {
    // puts appends a newline of its own.
    return [`echo "${phpQuotedBody(fmtLiteral.slice(1, -1))}\\n";`];
  }

  const text = emitCallExpr(e, ctx);
  return text ? [`${text};`] : [];
}

function emitCallExpr(e: Expr & { tag: "Call" }, ctx: Ctx): string {
  const args = e.args.map((a) => emitExpr(a, ctx, 0));

  switch (e.callee) {
    case "puts":
      return `print(${emitExpr(e.args[0] ?? { tag: "RawExpr", text: '""' }, ctx, PHP_PRECEDENCE["."] + 1)} . "\\n")`;
    case "printf":
      // A runtime format string is fine here — PHP printf takes one. The
      // specifiers are not rewritten, which is the only caveat.
      noteOnce(
        ctx,
        "PHP backend: printf with a non-literal format string is passed through unrewritten (%i and length modifiers will not work).",
      );
      return `printf(${args.join(", ")})`;
    case "scanf":
      return `fscanf(STDIN, ${args.join(", ")})`;
    case "strlen":
      return `strlen(${args[0] ?? '""'})`;
    case "abs":
    case "fabs":
      return `abs(${args[0] ?? ""})`;
    case "sqrt":
      return `sqrt(${args[0] ?? ""})`;
    case "floor":
      return `floor(${args[0] ?? ""})`;
    case "ceil":
      return `ceil(${args[0] ?? ""})`;
    case "round":
      return `round(${args[0] ?? ""})`;
    case "pow":
      // pow(), not `**`: PHP's `**` binds tighter than unary minus, so
      // `-2 ** 2` is -4 there. The function form has no such surprise.
      return `pow(${args[0] ?? ""}, ${args[1] ?? ""})`;
    case "exit":
      return `exit(${args[0] ?? "0"})`;
    case "malloc":
    case "calloc":
    case "free":
      noteOnce(ctx, `PHP backend: '${e.callee}' dropped — PHP manages memory.`);
      return "null";
    default:
      return `${e.callee}(${args.join(", ")})`;
  }
}

/* -------------------------------------------------------------- statements -- */

type Mode = "function" | "entry";

function assignText(s: Stmt & { tag: "Assign" }, ctx: Ctx): string {
  const target = emitExpr(s.target, ctx, ATOM_PREC);
  // There is no truncating `/=` in PHP, so an integral one must be expanded.
  if (s.op === "/=" && isIntegral(s.target, ctx) && isIntegral(s.value, ctx)) {
    return `${target} = intdiv(${target}, ${emitExpr(s.value, ctx, 0)})`;
  }
  return `${target} ${s.op} ${emitExpr(s.value, ctx, 0)}`;
}

/** A simple statement with no `;`, for a `for` header. Null when impossible. */
function inlineStmt(s: Stmt, ctx: Ctx): string | null {
  switch (s.tag) {
    case "VarDecl":
      // PHP has no declaration syntax; a decl in a for-init is just a store.
      return `$${s.name} = ${s.init ? emitExpr(s.init, ctx, 0) : defaultFor(s.type)}`;
    case "Assign":
      return assignText(s, ctx);
    case "ExprStmt": {
      if (s.expr.tag === "Call" && ["printf", "scanf", "puts"].includes(s.expr.callee)) return null;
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

function emitBody(stmts: Stmt[], indent: string, out: string[], ctx: Ctx, mode: Mode): void {
  for (const s of stmts) emitStmt(s, indent, out, ctx, mode);
}

function emitStmt(s: Stmt, indent: string, out: string[], ctx: Ctx, mode: Mode): void {
  const inner = indent + INDENT;

  switch (s.tag) {
    case "VarDecl":
      out.push(`${indent}$${s.name} = ${s.init ? emitExpr(s.init, ctx, 0) : defaultFor(s.type)};`);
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
      emitBody(s.then, inner, out, ctx, mode);
      let otherwise = s.otherwise;
      // PHP has `elseif` as one word, but `else if` is equally valid and
      // reads the same as the C it came from.
      while (otherwise && otherwise.length === 1 && otherwise[0].tag === "If") {
        const chained = otherwise[0];
        out.push(`${indent}} elseif (${emitExpr(chained.cond, ctx, 0)}) {`);
        emitBody(chained.then, inner, out, ctx, mode);
        otherwise = chained.otherwise;
      }
      if (otherwise && otherwise.length > 0) {
        out.push(`${indent}} else {`);
        emitBody(otherwise, inner, out, ctx, mode);
      }
      out.push(`${indent}}`);
      break;
    }

    case "While":
      out.push(`${indent}while (${emitExpr(s.cond, ctx, 0)}) {`);
      emitBody(s.body, inner, out, ctx, mode);
      out.push(`${indent}}`);
      break;

    case "DoWhile":
      // PHP has a real do-while, so the condition survives verbatim.
      out.push(`${indent}do {`);
      emitBody(s.body, inner, out, ctx, mode);
      out.push(`${indent}} while (${emitExpr(s.cond, ctx, 0)});`);
      break;

    case "ForRange": {
      const step = s.step.tag === "Literal" ? Number(s.step.value) : 1;
      const cmp = step > 0 ? (s.inclusive ? "<=" : "<") : s.inclusive ? ">=" : ">";
      const v = `$${s.varName}`;
      const update =
        step === 1 ? `${v}++`
        : step === -1 ? `${v}--`
        : step > 0 ? `${v} += ${step}`
        : `${v} -= ${-step}`;
      // No bound shifting: `<=` expresses "inclusive" directly, unlike a
      // half-open range, so the end expression is emitted untouched.
      out.push(
        `${indent}for (${v} = ${emitExpr(s.start, ctx, 0)}; ` +
          `${v} ${cmp} ${emitExpr(s.end, ctx, PHP_PRECEDENCE[cmp] + 1)}; ${update}) {`,
      );
      emitBody(s.body, inner, out, ctx, mode);
      out.push(`${indent}}`);
      break;
    }

    case "ForC": {
      const init = s.init ? inlineStmt(s.init, ctx) : "";
      const update = s.update ? inlineStmt(s.update, ctx) : "";
      const cond = s.cond ? emitExpr(s.cond, ctx, 0) : "";

      if (init !== null && update !== null) {
        out.push(`${indent}for (${init}; ${cond}; ${update}) {`);
        emitBody(s.body, inner, out, ctx, mode);
        out.push(`${indent}}`);
        break;
      }
      // An init or update that needs more than one line cannot sit in the
      // header. Desugaring moves the update to the end of the body, where a
      // `continue` skips it — the classic non-terminating translation.
      if (s.init) emitStmt(s.init, indent, out, ctx, mode);
      out.push(`${indent}while (${cond || "true"}) {`);
      emitBody(s.body, inner, out, ctx, mode);
      if (s.update) emitStmt(s.update, inner, out, ctx, mode);
      out.push(`${indent}}`);
      if (s.update && containsContinue(s.body)) {
        ctx.diags.push(
          warning("PHP backend: `continue` in this for-loop skips the update — the loop may not terminate."),
        );
      }
      break;
    }

    case "Return":
      if (mode === "entry") {
        // `return` in PHP's global scope is legal and ends the script, so the
        // control flow is kept. The VALUE is the one thing that cannot cross:
        // it is the include's return value, not the process exit status.
        if (s.value) {
          noteOnce(
            ctx,
            "PHP backend: main's return value is dropped — a top-level `return` value is not PHP's exit status. Use exit(n) if the code matters.",
          );
        }
        out.push(`${indent}return;`);
      } else {
        out.push(`${indent}${s.value ? `return ${emitExpr(s.value, ctx, 0)};` : "return;"}`);
      }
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

/* ------------------------------------------------------- global capture -- */

function identsInExpr(e: Expr, into: Set<string>): void {
  switch (e.tag) {
    case "Identifier":
      into.add(e.name);
      return;
    case "Binary":
      identsInExpr(e.left, into);
      identsInExpr(e.right, into);
      return;
    case "Unary":
    case "Cast":
      identsInExpr(e.tag === "Unary" ? e.operand : e.expr, into);
      return;
    case "Call":
      e.args.forEach((a) => identsInExpr(a, into));
      return;
    case "Index":
      identsInExpr(e.array, into);
      identsInExpr(e.index, into);
      return;
    case "Conditional":
      identsInExpr(e.cond, into);
      identsInExpr(e.then, into);
      identsInExpr(e.otherwise, into);
      return;
    case "ArrayAlloc":
      if (e.size) identsInExpr(e.size, into);
      return;
    default:
      return; // Literal, RawExpr
  }
}

function identsInStmts(stmts: Stmt[], into: Set<string>): void {
  for (const s of stmts) {
    switch (s.tag) {
      case "VarDecl":
        if (s.init) identsInExpr(s.init, into);
        break;
      case "Assign":
        identsInExpr(s.target, into);
        identsInExpr(s.value, into);
        break;
      case "ExprStmt":
        identsInExpr(s.expr, into);
        break;
      case "If":
        identsInExpr(s.cond, into);
        identsInStmts(s.then, into);
        identsInStmts(s.otherwise ?? [], into);
        break;
      case "While":
      case "DoWhile":
        identsInExpr(s.cond, into);
        identsInStmts(s.body, into);
        break;
      case "ForRange":
        identsInExpr(s.start, into);
        identsInExpr(s.end, into);
        identsInStmts(s.body, into);
        break;
      case "ForC":
        if (s.init) identsInStmts([s.init], into);
        if (s.cond) identsInExpr(s.cond, into);
        if (s.update) identsInStmts([s.update], into);
        identsInStmts(s.body, into);
        break;
      case "Return":
        if (s.value) identsInExpr(s.value, into);
        break;
      default:
        break;
    }
  }
}

/* ---------------------------------------------------------- emit function -- */

function emitFunction(fn: FunctionDecl, out: string[], ctx: Ctx, globalNames: string[]): void {
  const locals: TypeEnv = new Map();
  fn.params.forEach((p: Param) => locals.set(p.name, p.type));
  collectTypes(fn.body, locals);

  const env: TypeEnv = new Map(ctx.env);
  locals.forEach((t, name) => env.set(name, t));
  const local: Ctx = { ...ctx, env };

  if (fn.isEntry) {
    // Top-level code: globals are already in scope here, and a trailing
    // `return 0;` is pure noise once there is no function to return from.
    const body =
      fn.body.length > 0 && fn.body[fn.body.length - 1].tag === "Return"
        ? fn.body.slice(0, -1)
        : fn.body;
    emitBody(body, "", out, local, "entry");
    return;
  }

  const params = fn.params
    .map((p) => {
      const t = phpType(p.type);
      if (t === null) {
        noteOnce(
          local,
          `PHP backend: parameter '$${p.name}' of ${fn.name}() had no recoverable C type — no type declaration emitted.`,
        );
      }
      return `${t ? `${t} ` : ""}$${p.name}`;
    })
    .join(", ");

  const ret = phpType(fn.returnType);
  out.push(`function ${fn.name}(${params})${ret ? `: ${ret}` : ""} {`);

  // PHP does not inherit file scope into a function body. Anything the body
  // reads that is a module-level variable and is not shadowed locally has to
  // be imported by name, or the function silently sees null.
  const used = new Set<string>();
  identsInStmts(fn.body, used);
  const captured = globalNames.filter((g) => used.has(g) && !locals.has(g));
  if (captured.length > 0) {
    out.push(`${INDENT}global ${captured.map((g) => `$${g}`).join(", ")};`);
  }

  emitBody(fn.body, INDENT, out, local, "function");
  out.push("}");
}

/* ------------------------------------------------------------------ export -- */

export const phpBackend: Backend = {
  id: "php",
  emit(ir: Module): EmitResult {
    const out: string[] = [];
    const diags: Diagnostic[] = [];

    const globals: TypeEnv = new Map();
    const globalNames: string[] = [];
    const fns = new Map<string, IRType>();
    for (const top of ir.body) {
      if (top.tag === "GlobalVar") {
        globals.set(top.name, top.type);
        globalNames.push(top.name);
      } else {
        fns.set(top.name, top.returnType);
      }
    }

    const ctx: Ctx = { env: globals, fns, diags, noted: new Set() };

    let prevWasFunction = false;
    ir.body.forEach((top, i) => {
      if (i > 0 && (prevWasFunction || top.tag === "FunctionDecl")) out.push("");
      if (top.tag === "FunctionDecl") {
        emitFunction(top, out, ctx, globalNames);
        prevWasFunction = true;
      } else {
        out.push(`$${top.name} = ${top.init ? emitExpr(top.init, ctx, 0) : defaultFor(top.type)};`);
        prevWasFunction = false;
      }
    });

    const body = out.join("\n").replace(/[ \t]+$/gm, "").replace(/\n+$/, "");
    // The opening tag is not optional: without it the file is plain text, so
    // even the empty-module placeholder carries it.
    const code = body.trim() ? `<?php\n\n${body}` : "<?php\n// (nothing to translate)";
    // No closing `?>`: PSR-12 forbids it in a pure-PHP file, and a stray
    // newline after one would be emitted as output.
    return { code: `${code}\n`, diagnostics: diags };
  },
};
