/**
 * ADA BACKEND  —  IR Module  ─▶  Ada source
 * =====================================================================
 * Ada is the least C-shaped target here, and almost all of the work in this
 * file is one restructuring: **declarations are not statements**.
 *
 * C writes a declaration wherever it likes:
 *
 *     int sum = 0;
 *     for (int i = 0; i < n; i++) { int sq = i * i; sum += sq; }
 *
 * Ada has a declarative part that runs out BEFORE `begin`, so every `VarDecl`
 * anywhere in a body has to be lifted to the top of its subprogram, in source
 * order, while the executable half of the declaration stays where it was:
 *
 *     Sum : Integer := 0;
 *     Sq  : Integer;
 *     begin
 *        for I in 0 .. N - 1 loop
 *           Sq := I * I;          <- the initializer, left behind
 *
 * `planBody` is that pass. Two rules keep it honest:
 *
 *   - Only a declaration in the body's LEADING run of declarations keeps its
 *     initializer up top. Anything further in has to leave an assignment
 *     behind, because hoisting `Sq := I * I` into the declarative part would
 *     run it once, before the loop, instead of once per iteration.
 *
 *   - A `ForRange` variable is declared by the `for` itself and must NOT be
 *     hoisted — `for I in 0 .. 9 loop` already introduces `I`, and declaring
 *     it as well both hides the loop's own constant and changes what the code
 *     after the loop can see. The loop only needs a hoisted variable when it
 *     cannot be a real Ada `for` at all: a step other than ±1, a body that
 *     assigns to the variable (Ada's loop parameter is a constant), or a name
 *     that C already declared outside the loop and expects to survive it.
 *     Those three cases desugar to `while` over a hoisted variable instead.
 *
 * Other decisions worth knowing about:
 *
 *  - PRINTING. A formatted print of mixed text and numbers is genuinely
 *    awkward in Ada. The two options are `Ada.Integer_Text_IO.Put (N, Width
 *    => 0)`, which is exact but turns one C statement into several, and
 *    `Integer'Image`, which keeps `printf` as a single readable concatenation:
 *
 *        Put_Line ("Sum =" & Integer'Image (Sum) & " items");
 *
 *    This backend takes `Integer'Image`, so `Ada.Text_IO` is the only unit the
 *    preamble needs. The price is that `'Image` prints a leading space for a
 *    non-negative number. Where the C format already had a space before the
 *    conversion that space is dropped, so the common `"Sum = %d"` comes out
 *    right; where it did not, the output gains one space and a diagnostic says
 *    so. Floats keep `'Image`'s exponential form, which is NOT what `%f` does;
 *    that is a warning too.
 *
 *  - PARAMETERS ARE CONSTANTS. An Ada `in` parameter cannot be assigned, and C
 *    code mutates its parameters freely (`while (n > 1) { n--; }`). The
 *    parameter is therefore renamed `N_In` and a local `N : Integer := N_In;`
 *    is declared first, so the body needs no rewriting and still gets C's
 *    by-value semantics.
 *
 *  - PRECEDENCE is re-derived from Ada's own table, which is nothing like C's.
 *    `not` binds TIGHTER than `=`, so `!(a == b)` has to become `not (A = B)`;
 *    `and` and `or` share one level and may not be mixed without parentheses;
 *    unary minus binds looser than `*`. All three are handled in `emitExpr`.
 *
 *  - Integer `/` truncates in Ada exactly as in C, so division is left alone,
 *    and `rem` (not `mod`) is C's `%` because it takes the dividend's sign.
 *    What Ada will NOT do is mix Integer and Float in one expression, so
 *    `balance` inserts the conversions C performed silently.
 *
 * Ada has no bitwise operators on signed integers, no `continue`, and no
 * do-while; each of those is noted where it is worked around.
 */
import type { Backend, EmitResult } from "../core/pipeline";
import type { Expr, FunctionDecl, IRType, Module, Param, Stmt } from "../core/ir";
import { warning, type Diagnostic } from "../core/diagnostics";

const INDENT = "   ";

/* ------------------------------------------------------------------ naming -- */

/** Ada 2012's reserved words. Case-insensitive, so `End` collides too. */
const ADA_RESERVED = new Set([
  "abort", "abs", "abstract", "accept", "access", "aliased", "all", "and",
  "array", "at", "begin", "body", "case", "constant", "declare", "delay",
  "delta", "digits", "do", "else", "elsif", "end", "entry", "exception",
  "exit", "for", "function", "generic", "goto", "if", "in", "interface", "is",
  "limited", "loop", "mod", "new", "not", "null", "of", "or", "others", "out",
  "overriding", "package", "pragma", "private", "procedure", "protected",
  "raise", "range", "record", "rem", "renames", "requeue", "return",
  "reverse", "select", "separate", "some", "subtype", "synchronized",
  "tagged", "task", "terminate", "then", "type", "until", "use", "when",
  "while", "with", "xor",
]);

/** `result` → `Result`, `count_up` → `Count_Up`: Ada's conventional spelling. */
function adaName(name: string): string {
  const parts = name.split("_").filter((p) => p.length > 0);
  const joined = parts.map((p) => p[0].toUpperCase() + p.slice(1)).join("_");
  const out = joined.length > 0 ? joined : name;
  return ADA_RESERVED.has(out.toLowerCase()) ? `${out}_V` : out;
}

/* ------------------------------------------------------------------ types -- */

const isIntegralType = (t: IRType): boolean => t.tag === "Int" || t.tag === "Char";
const isFloatingType = (t: IRType): boolean => t.tag === "Float" || t.tag === "Double";

function typeName(t: IRType, ctx: Ctx): string {
  switch (t.tag) {
    case "Int":
      return "Integer";
    case "Float":
      return "Float";
    case "Double":
      return "Long_Float";
    case "Char":
      return "Character";
    case "Bool":
      return "Boolean";
    case "String":
      return "String";
    case "Void":
      return "";
    case "Array": {
      // An array PARAMETER needs a named type; a local array can be anonymous.
      const element = typeName(t.element, ctx);
      const name = `${element}_Array`;
      ctx.arrayTypes.set(name, element);
      return name;
    }
    case "Unknown":
      return "Integer";
  }
}

/** Ada is strict about literal kinds: `F : Float := 0;` does not compile. */
function defaultFor(t: IRType): string {
  switch (t.tag) {
    case "Float":
    case "Double":
      return "0.0";
    case "Bool":
      return "False";
    case "Char":
      return "ASCII.NUL";
    case "String":
      return '""';
    default:
      return "0";
  }
}

/* ------------------------------------------------------------ precedence -- */

/**
 * Ada's binding power, loosest first. Not C's table: the logical operators all
 * share one level, relational operators sit above them, and `not` is up with
 * `**` and `abs` rather than down with unary minus.
 */
const ADA_PREC: Record<string, number> = {
  "and": 1, "or": 1, "xor": 1, "and then": 1, "or else": 1,
  "=": 2, "/=": 2, "<": 2, "<=": 2, ">": 2, ">=": 2,
  "+": 3, "-": 3, "&": 3,
  "*": 5, "/": 5, "mod": 5, "rem": 5,
  "**": 6,
};

const LOGICAL_PREC = 1;
const RELATIONAL_PREC = 2;
const ADDING_PREC = 3;
const UNARY_PREC = 4;
const MULTIPLYING_PREC = 5;
const HIGHEST_PREC = 6;
const ATOM_PREC = 99;

const LOGICAL = new Set(["and", "or", "xor", "and then", "or else"]);
const RELATIONAL = new Set(["=", "/=", "<", "<=", ">", ">="]);

/** C operator → Ada operator. The rest keep their spelling. */
const ADA_BINARY: Record<string, string> = {
  "==": "=",
  "!=": "/=",
  "&&": "and then", // C's && is short-circuit, so `and then`, not `and`
  "||": "or else",
  "&": "and",
  "|": "or",
  "^": "xor",
  "%": "rem", // `rem` takes the dividend's sign, as C's % does; `mod` does not
};

/* -------------------------------------------------------------- context -- */

interface Ctx {
  env: Map<string, IRType>;
  diags: Diagnostic[];
  /** C name → declared return type, for conversions around a call's result. */
  returns: Map<string, IRType>;
  /** Names of functions declared in this module, for call-vs-procedure checks. */
  known: Set<string>;
  /** Named array types this emission turned out to need, for the preamble. */
  arrayTypes: Map<string, string>;
  /** Library units the emitted code needs `with`ing. */
  units: Set<string>;
  /** `VarDecl`s whose initializer went up into the declarative part. */
  prologue: Set<Stmt>;
  /** `ForRange`s that cannot be an Ada `for` and run as a `while` instead. */
  desugared: Set<Stmt>;
  /** The label a `continue` in the innermost loop jumps to. */
  continueLabel: string | null;
  seq: { label: number; discard: number };
  /** Set once the leading-space quirk of `'Image` has been reported. */
  imageSpaceWarned: boolean;
}

const UNKNOWN: IRType = { tag: "Unknown" };
const INT: IRType = { tag: "Int" };
const FLOAT: IRType = { tag: "Float" };
const DOUBLE: IRType = { tag: "Double" };
const BOOL: IRType = { tag: "Bool" };

const rank = (t: IRType): number =>
  t.tag === "Double" ? 4 : t.tag === "Float" ? 3 : t.tag === "Int" ? 2 : t.tag === "Char" ? 1 : 0;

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
          return DOUBLE; // an unsuffixed C literal is a double, as in C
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
          return FLOAT;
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

/* --------------------------------------------------------- conversions -- */

/** `2` → `2.0`: an integer literal cannot stand in for a real one in Ada. */
const realLiteral = (value: string): string => (/[.eE]/.test(value) ? value : `${value}.0`);

/** Truncate a real literal the way C's conversion to int would. */
const truncLiteral = (value: string): string => String(Math.trunc(Number(value)));

/**
 * Put `e` into a slot of type `target`. Ada performs NO implicit numeric
 * conversions, so everything C left to the compiler has to be written out —
 * including the direction C never thinks about, `Integer` into `Float`.
 */
function convert(e: Expr, target: IRType, ctx: Ctx): string {
  const src = inferType(e, ctx);

  if (isFloatingType(target)) {
    if (e.tag === "Literal" && e.kind === "int") return realLiteral(e.value);
    if (e.tag === "Literal" && e.kind === "float") return realLiteral(e.value);
    if (isIntegralType(src)) return `${typeName(target, ctx)} (${emitExpr(e, ctx, 0)})`;
    if (src.tag !== target.tag && isFloatingType(src)) {
      return `${typeName(target, ctx)} (${emitExpr(e, ctx, 0)})`;
    }
    return emitExpr(e, ctx, 0);
  }

  if (isIntegralType(target) && isFloatingType(src)) {
    if (e.tag === "Literal" && e.kind === "float") return truncLiteral(e.value);
    // Ada's conversion ROUNDS where C truncates, so truncate first.
    return `Integer (${typeName(src, ctx)}'Truncation (${emitExpr(e, ctx, 0)}))`;
  }

  if (target.tag === "Bool" && src.tag !== "Bool" && src.tag !== "Unknown") {
    return `${emitExpr(e, ctx, RELATIONAL_PREC)} /= ${isFloatingType(src) ? "0.0" : "0"}`;
  }

  if (isIntegralType(target) && src.tag === "Bool") {
    // C's comparisons are ints; Ada has no Boolean→Integer conversion at all.
    return `(if ${emitExpr(e, ctx, 0)} then 1 else 0)`;
  }

  return emitExpr(e, ctx, 0);
}

/* ------------------------------------------------------- emit expression -- */

/** One side of an arithmetic operator, converted if the other side is real. */
function balanced(e: Expr, other: IRType, ctx: Ctx, min: number): string {
  const mine = inferType(e, ctx);
  if (isFloatingType(other) && isIntegralType(mine)) {
    if (e.tag === "Literal" && e.kind === "int") return realLiteral(e.value);
    return `${typeName(other, ctx)} (${emitExpr(e, ctx, 0)})`;
  }
  return emitExpr(e, ctx, min);
}

/** `min` is the precedence the surrounding context requires; below it, parenthesise. */
function emitExpr(e: Expr, ctx: Ctx, min = 0): string {
  const wrap = (text: string, prec: number) => (prec < min ? `(${text})` : text);

  switch (e.tag) {
    case "Literal":
      switch (e.kind) {
        case "bool":
          return e.value === "true" ? "True" : "False";
        case "char":
          return charLiteral(e.value, ctx);
        case "string": {
          const pieces = stringPieces(e.value.slice(1, -1), ctx);
          if (pieces.length === 0) return '""';
          // Ada string literals have no escapes, so `"a\nb"` becomes a
          // concatenation with ASCII.LF — which is a `&` expression.
          return pieces.length === 1 ? pieces[0] : wrap(pieces.join(" & "), ADDING_PREC);
        }
        case "float":
          return realLiteral(e.value);
        default:
          return e.value;
      }

    case "Identifier":
      if (e.name === "NULL") {
        ctx.diags.push(warning("Ada backend: NULL has no meaning without an access type; emitted as 0."));
        return "0";
      }
      return adaName(e.name);

    case "Binary": {
      if (e.op === "<<" || e.op === ">>") {
        // Ada has no shift operators outside modular types and Interfaces.
        ctx.diags.push(
          warning(`Ada backend: '${e.op}' rewritten as a power of two — exact for non-negative values only.`),
        );
        const op = e.op === "<<" ? "*" : "/";
        const text = `${emitExpr(e.left, ctx, MULTIPLYING_PREC)} ${op} 2 ** ${emitExpr(e.right, ctx, HIGHEST_PREC + 1)}`;
        return wrap(text, MULTIPLYING_PREC);
      }

      const op = ADA_BINARY[e.op] ?? e.op;
      const prec = ADA_PREC[op] ?? ATOM_PREC;

      if (["and", "or", "xor"].includes(op) && !["&&", "||"].includes(e.op)) {
        // C's bitwise operators on a signed int. Ada's and/or/xor are defined
        // for Boolean and modular types only, so this needs a human.
        ctx.diags.push(
          warning(`Ada backend: bitwise '${e.op}' emitted as '${op}' — Ada defines it for Boolean and modular types, not Integer.`),
        );
      }

      if (LOGICAL.has(op)) {
        // `A and B or C` is illegal in Ada: the levels are the same and mixing
        // them needs parentheses. Only a chain of the IDENTICAL operator may
        // stand unbracketed.
        const leftOp = e.left.tag === "Binary" ? (ADA_BINARY[e.left.op] ?? e.left.op) : "";
        const leftMin = leftOp === op ? LOGICAL_PREC : LOGICAL_PREC + 1;
        const text = `${emitExpr(e.left, ctx, leftMin)} ${op} ${emitExpr(e.right, ctx, LOGICAL_PREC + 1)}`;
        return wrap(text, LOGICAL_PREC);
      }

      if (RELATIONAL.has(op)) {
        const chained = (side: Expr) => side.tag === "Binary" && RELATIONAL.has(ADA_BINARY[side.op] ?? side.op);
        if (chained(e.left) || chained(e.right)) {
          ctx.diags.push(warning(`Ada backend: a comparison of comparisons has no Ada form — '${e.op}' is not chainable.`));
        }
      }

      const lt = inferType(e.left, ctx);
      const rt = inferType(e.right, ctx);
      const left = balanced(e.left, rt, ctx, prec);
      const right = balanced(e.right, lt, ctx, prec + 1);
      return wrap(`${left} ${op} ${right}`, prec);
    }

    case "Unary": {
      if (e.op === "++" || e.op === "--") {
        ctx.diags.push(warning(`Ada backend: '${e.op}' used as a value has no Ada form; the operand is left as-is.`));
        return emitExpr(e.operand, ctx, min);
      }
      if (e.op === "!") {
        const t = inferType(e.operand, ctx);
        if (t.tag !== "Bool" && t.tag !== "Unknown") {
          // `not N` is not legal for an Integer: C's `!n` is `n = 0`.
          return wrap(
            `${emitExpr(e.operand, ctx, RELATIONAL_PREC)} = ${isFloatingType(t) ? "0.0" : "0"}`,
            RELATIONAL_PREC,
          );
        }
      }
      if (e.op === "!" || e.op === "~") {
        if (e.op === "~") {
          ctx.diags.push(warning("Ada backend: bitwise '~' emitted as 'not' — Ada defines it for Boolean and modular types, not Integer."));
        }
        // `not` is a HIGHEST-precedence operator, so `not A = B` would parse as
        // `(not A) = B`. The operand is bracketed accordingly.
        return wrap(`not ${emitExpr(e.operand, ctx, HIGHEST_PREC)}`, HIGHEST_PREC);
      }
      if (e.op === "-" || e.op === "+") {
        return wrap(`${e.op}${emitExpr(e.operand, ctx, HIGHEST_PREC)}`, UNARY_PREC);
      }
      ctx.diags.push(warning(`Ada backend: unary '${e.op}' has no Ada form.`));
      return emitExpr(e.operand, ctx, min);
    }

    case "Index":
      // Ada indexes with parentheses — the same syntax as a call, by design.
      return `${emitExpr(e.array, ctx, ATOM_PREC)} (${emitExpr(e.index, ctx, 0)})`;

    case "Conditional":
      // Ada 2012's conditional expression. The brackets are part of it.
      return `(if ${emitExpr(e.cond, ctx, 0)} then ${emitExpr(e.then, ctx, 0)} else ${emitExpr(e.otherwise, ctx, 0)})`;

    case "Cast": {
      if (e.to.tag === "Unknown") {
        ctx.diags.push(warning("Ada backend: pointer cast dropped — Ada has no equivalent without access types."));
        return emitExpr(e.expr, ctx, min);
      }
      if (e.to.tag === "Char") {
        return `Character'Val (${emitExpr(e.expr, ctx, 0)})`;
      }
      return convert(e.expr, e.to, ctx);
    }

    case "ArrayAlloc":
      // Only a declaration can allocate in Ada; there is no `new int[n]`
      // expression without access types.
      ctx.diags.push(warning("Ada backend: an array allocation outside a declaration has no Ada form."));
      return `(others => ${defaultFor(e.element)})`;

    case "Call":
      return emitCallExpr(e, ctx);

    case "RawExpr":
      return e.text;
  }
}

/* --------------------------------------------------------- string literals -- */

const ADA_ESCAPES: Record<string, string> = {
  n: "ASCII.LF",
  t: "ASCII.HT",
  r: "ASCII.CR",
  "0": "ASCII.NUL",
  a: "ASCII.BEL",
  b: "ASCII.BS",
  f: "ASCII.FF",
  v: "ASCII.VT",
};

/**
 * Ada string literals have no escape sequences at all, so a C literal splits
 * into quoted runs joined to ASCII control characters by `&`.
 */
function stringPieces(inner: string, ctx: Ctx): string[] {
  const pieces: string[] = [];
  let buf = "";
  const flush = () => {
    if (buf.length > 0) pieces.push(`"${buf}"`);
    buf = "";
  };

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "\\") {
      const next = inner[i + 1] ?? "";
      i++;
      if (ADA_ESCAPES[next]) {
        flush();
        pieces.push(ADA_ESCAPES[next]);
        continue;
      }
      if (next === "\\") {
        buf += "\\";
        continue;
      }
      if (next === '"') {
        buf += '""'; // a doubled quote is how Ada writes one
        continue;
      }
      ctx.diags.push(warning(`Ada backend: escape '\\${next}' has no Ada spelling; kept literally.`));
      buf += next;
      continue;
    }
    buf += ch === '"' ? '""' : ch;
  }
  flush();
  return pieces;
}

/** C's `'a'` is Ada's `'a'`, but `'\n'` has to become a named character. */
function charLiteral(value: string, ctx: Ctx): string {
  const inner = value.slice(1, -1);
  if (inner.startsWith("\\")) {
    const next = inner[1] ?? "";
    if (ADA_ESCAPES[next]) return ADA_ESCAPES[next];
    if (next === "\\") return "'\\'";
    if (next === "'") return "'''";
    ctx.diags.push(warning(`Ada backend: escape '\\${next}' has no Ada spelling; kept literally.`));
    return `'${next}'`;
  }
  return `'${inner}'`;
}

/* -------------------------------------------------------------- intrinsics -- */

/** `Integer'Image`, `Float'Image`, … for whatever the argument turns out to be. */
function imageOf(e: Expr, ctx: Ctx, floatSpec: boolean): string {
  const t = inferType(e, ctx);
  const inner = emitExpr(e, ctx, 0);
  if (floatSpec) {
    ctx.diags.push(
      warning("Ada backend: '%f' printed with 'Image — exponential form, and the precision is lost."),
    );
    const name = t.tag === "Double" ? "Long_Float" : "Float";
    return `${name}'Image (${isIntegralType(t) ? `${name} (${inner})` : inner})`;
  }
  if (isFloatingType(t)) {
    const name = t.tag === "Double" ? "Long_Float" : "Float";
    return `${name}'Image (${inner})`;
  }
  return `Integer'Image (${inner})`;
}

/**
 * `printf("Sum = %d\n", s)` → `Put_Line ("Sum =" & Integer'Image (S));`
 *
 * The pieces are built left to right; a conversion flushes the literal run
 * before it. `'Image` emits its own leading space, so a space already in the
 * format is absorbed rather than printed twice — and when there is none to
 * absorb, the extra space is reported instead of hidden.
 */
function printfStmt(fmt: string, args: Expr[], ctx: Ctx): string[] {
  const inner = fmt.slice(1, -1);
  const pieces: string[] = [];
  const kinds: Array<"text" | "image" | "char" | "other"> = [];
  let buf = "";
  let argIndex = 0;

  const flush = () => {
    if (buf.length > 0) {
      pieces.push(`"${buf}"`);
      kinds.push("text");
      buf = "";
    }
  };

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];

    if (ch === "\\") {
      const next = inner[i + 1] ?? "";
      i++;
      if (ADA_ESCAPES[next]) {
        flush();
        pieces.push(ADA_ESCAPES[next]);
        kinds.push("other");
        continue;
      }
      if (next === "\\") buf += "\\";
      else if (next === '"') buf += '""';
      else buf += next;
      continue;
    }
    if (ch !== "%") {
      buf += ch === '"' ? '""' : ch;
      continue;
    }
    if (inner[i + 1] === "%") {
      buf += "%";
      i++;
      continue;
    }

    // Skip flags, width, precision and length to the conversion character.
    let j = i + 1;
    while (j < inner.length && /[-+ 0#]/.test(inner[j])) j++;
    let width = "";
    while (j < inner.length && /[0-9]/.test(inner[j])) width += inner[j++];
    let precision = "";
    if (inner[j] === ".") {
      j++;
      while (j < inner.length && /[0-9]/.test(inner[j])) precision += inner[j++];
    }
    while (j < inner.length && /[hlLqjzt*]/.test(inner[j])) j++;
    const conv = inner[j] ?? "d";
    i = j;

    if (width || precision) {
      ctx.diags.push(warning(`Ada backend: field width in '%${width}${precision ? "." + precision : ""}${conv}' dropped.`));
    }

    const arg = args[argIndex];
    argIndex++;
    if (!arg) {
      ctx.diags.push(warning(`Ada backend: '%${conv}' has no matching argument.`));
      continue;
    }

    if (conv === "s") {
      // A literal string belongs in the text, where it reads better.
      if (arg.tag === "Literal" && arg.kind === "string") {
        buf += arg.value.slice(1, -1).replace(/"/g, '""');
        continue;
      }
      flush();
      pieces.push(emitExpr(arg, ctx, ADDING_PREC + 1));
      kinds.push("other");
      continue;
    }
    if (conv === "c") {
      flush();
      pieces.push(emitExpr(arg, ctx, ADDING_PREC + 1));
      kinds.push("char");
      continue;
    }
    if (/[xXo]/.test(conv)) {
      ctx.diags.push(warning(`Ada backend: '%${conv}' printed in decimal — 'Image has no radix form.`));
    }

    flush();
    // Absorb the space the format already has, since 'Image supplies one.
    const last = pieces.length - 1;
    if (last >= 0 && kinds[last] === "text" && pieces[last].endsWith(' "')) {
      pieces[last] = pieces[last].slice(0, -2) + '"';
      if (pieces[last] === '""') {
        pieces.pop();
        kinds.pop();
      }
    } else if (!ctx.imageSpaceWarned) {
      ctx.imageSpaceWarned = true;
      ctx.diags.push(
        warning("Ada backend: 'Image prints a leading space before a non-negative number, so this line gains one."),
      );
    }
    pieces.push(imageOf(arg, ctx, /[feEgG]/.test(conv)));
    kinds.push("image");
  }
  flush();

  // A trailing newline chooses Put_Line instead of being printed.
  let newline = false;
  if (pieces.length > 0 && pieces[pieces.length - 1] === "ASCII.LF") {
    newline = true;
    pieces.pop();
    kinds.pop();
  }

  if (pieces.length === 0) return [newline ? "New_Line;" : "null;"];
  if (pieces.length === 1 && kinds[0] === "char") {
    // Put_Line takes a String; a lone Character needs the two-call form.
    return newline ? [`Put (${pieces[0]});`, "New_Line;"] : [`Put (${pieces[0]});`];
  }
  return [`${newline ? "Put_Line" : "Put"} (${pieces.join(" & ")});`];
}

/**
 * C's `scanf` has no Ada counterpart. `Integer'Value (Get_Line)` is the
 * closest readable form and needs nothing beyond Ada.Text_IO, at the cost of
 * reading a whole line per value where C reads whitespace-separated tokens.
 */
function scanfLines(fmt: string, targets: Expr[], ctx: Ctx): string[] {
  const specs = fmt.slice(1, -1).match(/%[-+ 0#]*[0-9]*(?:\.[0-9]+)?[hlLqjzt]*([a-zA-Z])/g) ?? [];
  if (targets.length > 1) {
    ctx.diags.push(
      warning("Ada backend: scanf reads one line per value here; C's scanf splits on whitespace instead."),
    );
  }
  return targets.map((t, k) => {
    const name = emitExpr(t, ctx, ATOM_PREC);
    const conv = specs[k]?.slice(-1) ?? "d";
    if (/[fgeEG]/.test(conv)) {
      const type = inferType(t, ctx).tag === "Double" ? "Long_Float" : "Float";
      return `${name} := ${type}'Value (Get_Line);`;
    }
    if (/[diuxXo]/.test(conv)) return `${name} := Integer'Value (Get_Line);`;
    ctx.diags.push(warning(`Ada backend: scanf '%${conv}' into a fixed-length String may raise Constraint_Error.`));
    return `${name} := Get_Line;`;
  });
}

function emitCallExpr(e: Expr & { tag: "Call" }, ctx: Ctx): string {
  const args = e.args.map((a) => emitExpr(a, ctx, 0));

  switch (e.callee) {
    case "puts":
      return `Put_Line (${args[0] ?? '""'})`;
    case "strlen":
      return `${args[0] ?? ""}'Length`;
    case "abs":
    case "fabs":
      // `abs` is an operator in Ada, not a function.
      return `abs ${e.args[0] ? emitExpr(e.args[0], ctx, HIGHEST_PREC) : ""}`;
    case "sqrt":
      ctx.units.add("Ada.Numerics.Elementary_Functions");
      return `Sqrt (${e.args[0] ? convert(e.args[0], FLOAT, ctx) : ""})`;
    case "pow":
      ctx.diags.push(
        warning("Ada backend: 'pow' emitted as '**', whose right operand must be an Integer for an Integer base."),
      );
      return `${args[0] ?? ""} ** ${args[1] ?? ""}`;
    case "malloc":
    case "calloc":
    case "free":
      ctx.diags.push(warning(`Ada backend: '${e.callee}' dropped — Ada manages storage through its own types.`));
      return "0";
    default: {
      if (!ctx.known.has(e.callee)) {
        ctx.diags.push(warning(`Ada backend: '${e.callee}' has no Ada library mapping; emitted as-is.`));
      }
      return args.length > 0 ? `${adaName(e.callee)} (${args.join(", ")})` : adaName(e.callee);
    }
  }
}

/** A call standing alone as a statement. May need several lines. */
function emitCallStmt(e: Expr & { tag: "Call" }, ctx: Ctx, indent: string, out: string[]): void {
  const fmt = e.args[0]?.tag === "Literal" && e.args[0].kind === "string" ? e.args[0].value : null;

  if (e.callee === "printf" && fmt) {
    for (const line of printfStmt(fmt, e.args.slice(1), ctx)) out.push(indent + line);
    return;
  }
  if (e.callee === "printf") {
    ctx.diags.push(warning("Ada backend: printf with a non-literal format cannot be reconstructed."));
    out.push(indent + `Put_Line (${e.args.map((a) => emitExpr(a, ctx, 0)).join(" & ")});`);
    return;
  }
  if (e.callee === "scanf" && fmt && e.args.length > 1) {
    for (const line of scanfLines(fmt, e.args.slice(1), ctx)) out.push(indent + line);
    return;
  }
  if (e.callee === "malloc" || e.callee === "calloc" || e.callee === "free") {
    ctx.diags.push(warning(`Ada backend: '${e.callee}' dropped — Ada manages storage through its own types.`));
    out.push(indent + `-- ${e.callee} (…) dropped: Ada manages storage through its own types`);
    return;
  }

  const result = ctx.returns.get(e.callee);
  if (result && result.tag !== "Void") {
    // Ada forbids discarding a function result, so the call is kept inside a
    // block that has somewhere to put it.
    const name = `Discard_${++ctx.seq.discard}`;
    ctx.diags.push(
      warning(`Ada backend: the result of '${e.callee}' is discarded, which Ada forbids; wrapped in a block.`),
    );
    out.push(indent + "declare");
    out.push(indent + INDENT + `${name} : constant ${typeName(result, ctx)} := ${emitCallExpr(e, ctx)};`);
    out.push(indent + "begin");
    out.push(indent + INDENT + "null;");
    out.push(indent + "end;");
    return;
  }

  out.push(indent + `${emitCallExpr(e, ctx)};`);
}

/* ------------------------------------------------- the hoisting pass -- */

const stepOf = (s: Stmt & { tag: "ForRange" }): number =>
  s.step.tag === "Literal" ? Number(s.step.value) : NaN;

/** Does this body assign to `name`? Ada's loop parameter is a constant. */
function assignsTo(stmts: Stmt[], name: string): boolean {
  return stmts.some((s) => {
    switch (s.tag) {
      case "Assign":
        return s.target.tag === "Identifier" && s.target.name === name;
      case "If":
        return assignsTo(s.then, name) || assignsTo(s.otherwise ?? [], name);
      case "While":
      case "DoWhile":
      case "ForRange":
        return assignsTo(s.body, name);
      case "ForC":
        return (s.init ? assignsTo([s.init], name) : false) || assignsTo(s.body, name) || (s.update ? assignsTo([s.update], name) : false);
      default:
        return false;
    }
  });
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
    case "ArrayAlloc":
      return e.size ? containsCall(e.size) : false;
    default:
      return false;
  }
}

interface Plan {
  /** The declarative part, in order, without indentation. */
  decls: string[];
  /** Params that had to be copied because the body assigns to them. */
  copied: Set<string>;
}

/** The declaration text for one hoisted variable. */
function declFor(s: Stmt & { tag: "VarDecl" }, keepInit: boolean, ctx: Ctx): string {
  const name = adaName(s.name);

  if (s.type.tag === "Array") {
    const element = typeName(s.type.element, ctx);
    const alloc = s.init?.tag === "ArrayAlloc" ? s.init : null;
    if (!alloc || !alloc.size) {
      ctx.diags.push(
        warning(`Ada backend: '${s.name}' needs a bound Ada can see; declared with a single element.`),
      );
      return `${name} : array (0 .. 0) of ${element};`;
    }
    if (!keepInit && !(alloc.size.tag === "Literal")) {
      ctx.diags.push(
        warning(`Ada backend: '${s.name}' is declared at the top of the subprogram, so its bound is taken before the statements run.`),
      );
    }
    // C arrays are 0-based, and so is this one, so indexing is unchanged.
    const upper =
      alloc.size.tag === "Literal" && /^\d+$/.test(alloc.size.value)
        ? String(Number(alloc.size.value) - 1)
        : `${emitExpr(alloc.size, ctx, ADDING_PREC)} - 1`;
    return `${name} : array (0 .. ${upper}) of ${element};`;
  }

  if (s.type.tag === "Unknown") {
    ctx.diags.push(warning(`Ada backend: '${s.name}' has no known type; declared as Integer.`));
  }
  const type = typeName(s.type, ctx);
  if (keepInit && s.init) return `${name} : ${type} := ${convert(s.init, s.type, ctx)};`;
  return `${name} : ${type};`;
}

/**
 * Walk a body and decide what its declarative part looks like. This is the
 * pass the whole backend is organised around; see the file header.
 */
function planBody(body: Stmt[], params: Param[], ctx: Ctx): Plan {
  const decls: string[] = [];
  const seen = new Set<string>();
  const copied = new Set<string>();

  for (const p of params) {
    seen.add(p.name);
    if (!assignsTo(body, p.name)) continue;
    // An `in` parameter is a constant in Ada; C's is an ordinary local.
    copied.add(p.name);
    decls.push(`${adaName(p.name)} : ${typeName(p.type, ctx)} := ${adaName(p.name)}_In;`);
  }

  const walk = (stmts: Stmt[], top: boolean): void => {
    let prologue = top;

    for (const s of stmts) {
      if (s.tag === "VarDecl") {
        const keepInit = prologue && !!s.init && !containsCall(s.init);
        if (seen.has(s.name)) {
          ctx.diags.push(
            warning(`Ada backend: two declarations of '${s.name}' in one subprogram collapse into one — C's inner scope is gone.`),
          );
        } else {
          seen.add(s.name);
          decls.push(declFor(s, keepInit, ctx));
        }
        if (keepInit) ctx.prologue.add(s);
        continue;
      }

      prologue = false;

      switch (s.tag) {
        case "If":
          walk(s.then, false);
          walk(s.otherwise ?? [], false);
          break;
        case "While":
        case "DoWhile":
          walk(s.body, false);
          break;
        case "ForRange": {
          const step = stepOf(s);
          const need = !(step === 1 || step === -1) || assignsTo(s.body, s.varName) || seen.has(s.varName);
          if (need) {
            // Only THEN does the loop variable need declaring: a real Ada
            // `for` introduces its own, and hoisting it would hide that one.
            ctx.desugared.add(s);
            if (!seen.has(s.varName)) {
              seen.add(s.varName);
              decls.push(`${adaName(s.varName)} : Integer;`);
            }
          }
          walk(s.body, false);
          break;
        }
        case "ForC":
          if (s.init) walk([s.init], false);
          walk(s.body, false);
          if (s.update) walk([s.update], false);
          break;
        default:
          break;
      }
    }
  };

  walk(body, true);
  return { decls, copied };
}

/* ---------------------------------------------------------- emit statement -- */

interface FnCtx {
  isEntry: boolean;
  returnType: IRType;
}

/** A sequence of statements; Ada needs `null;` where C had nothing. */
function emitSeq(stmts: Stmt[], indent: string, out: string[], ctx: Ctx, fn: FnCtx): void {
  const before = out.length;
  for (const s of stmts) emitStmt(s, indent, out, ctx, fn);
  if (out.length === before) out.push(indent + "null;");
}

/** Ada has no `continue`; a goto to the end of the loop body is the idiom. */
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

/** Emit a loop body, giving it a continue label only if something needs one. */
function emitLoopBody(body: Stmt[], indent: string, out: string[], ctx: Ctx, fn: FnCtx): void {
  const outer = ctx.continueLabel;
  const label = containsContinue(body) ? `Continue_${++ctx.seq.label}` : null;
  ctx.continueLabel = label;
  emitSeq(body, indent, out, ctx, fn);
  if (label) out.push(indent + `<<${label}>> null;`);
  ctx.continueLabel = outer;
}

/** Constant-fold the `± 1` a loop bound needs. */
function shiftBound(end: Expr, by: number, ctx: Ctx): string {
  if (end.tag === "Literal" && end.kind === "int" && /^-?\d+$/.test(end.value)) {
    return String(Number(end.value) + by);
  }
  const text = emitExpr(end, ctx, ADDING_PREC);
  return by > 0 ? `${text} + ${by}` : `${text} - ${Math.abs(by)}`;
}

function emitStmt(s: Stmt, indent: string, out: string[], ctx: Ctx, fn: FnCtx): void {
  const inner = indent + INDENT;

  switch (s.tag) {
    case "VarDecl":
      // The declaration itself was hoisted by planBody. What stays here is the
      // initializer, as an assignment, unless it went up with the declaration.
      if (!ctx.prologue.has(s) && s.init && s.type.tag !== "Array") {
        out.push(indent + `${adaName(s.name)} := ${convert(s.init, s.type, ctx)};`);
      }
      break;

    case "Assign": {
      const target = emitExpr(s.target, ctx, ATOM_PREC);
      const slot = inferType(s.target, ctx);
      if (s.op === "=") {
        out.push(indent + `${target} := ${convert(s.value, slot, ctx)};`);
        break;
      }
      // Ada has no compound assignment; the target is repeated instead.
      const op = ADA_BINARY[s.op.slice(0, -1)] ?? s.op.slice(0, -1);
      const prec = ADA_PREC[op] ?? ATOM_PREC;
      if (s.target.tag === "Index" && containsCall(s.target.index)) {
        ctx.diags.push(
          warning(`Ada backend: '${s.op}' repeats its target, so the index expression is evaluated twice.`),
        );
      }
      const value = balanced(s.value, slot, ctx, prec + 1);
      out.push(indent + `${target} := ${target} ${op} ${value};`);
      break;
    }

    case "ExprStmt":
      if (s.expr.tag === "Call") {
        emitCallStmt(s.expr, ctx, indent, out);
      } else {
        ctx.diags.push(warning("Ada backend: an expression is not a statement in Ada; emitted as a comment."));
        out.push(indent + `-- ${emitExpr(s.expr, ctx, 0)}`);
      }
      break;

    case "If": {
      out.push(indent + `if ${condition(s.cond, ctx)} then`);
      emitSeq(s.then, inner, out, ctx, fn);
      let otherwise = s.otherwise;
      while (otherwise && otherwise.length === 1 && otherwise[0].tag === "If") {
        const chained = otherwise[0];
        out.push(indent + `elsif ${condition(chained.cond, ctx)} then`);
        emitSeq(chained.then, inner, out, ctx, fn);
        otherwise = chained.otherwise;
      }
      if (otherwise && otherwise.length > 0) {
        out.push(indent + "else");
        emitSeq(otherwise, inner, out, ctx, fn);
      }
      out.push(indent + "end if;");
      break;
    }

    case "While":
      out.push(indent + `while ${condition(s.cond, ctx)} loop`);
      emitLoopBody(s.body, inner, out, ctx, fn);
      out.push(indent + "end loop;");
      break;

    case "DoWhile":
      // Ada has no do-while: a bare `loop` with the test at the bottom is the
      // standard shape, and it keeps the condition rather than dropping it.
      out.push(indent + "loop");
      {
        const outerLabel = ctx.continueLabel;
        const label = containsContinue(s.body) ? `Continue_${++ctx.seq.label}` : null;
        ctx.continueLabel = label;
        emitSeq(s.body, inner, out, ctx, fn);
        if (label) out.push(inner + `<<${label}>> null;`);
        ctx.continueLabel = outerLabel;
      }
      out.push(inner + `exit when not (${condition(s.cond, ctx)});`);
      out.push(indent + "end loop;");
      break;

    case "ForRange": {
      const v = adaName(s.varName);
      const step = stepOf(s);

      if (!ctx.desugared.has(s)) {
        // The real thing. Ada's `for` always steps by one, so a descending C
        // loop becomes `reverse` over the same bounds.
        const range =
          step === 1
            ? `${emitExpr(s.start, ctx, ADDING_PREC)} .. ${s.inclusive ? emitExpr(s.end, ctx, ADDING_PREC) : shiftBound(s.end, -1, ctx)}`
            : `reverse ${s.inclusive ? emitExpr(s.end, ctx, ADDING_PREC) : shiftBound(s.end, 1, ctx)} .. ${emitExpr(s.start, ctx, ADDING_PREC)}`;
        out.push(indent + `for ${v} in ${range} loop`);
        emitLoopBody(s.body, inner, out, ctx, fn);
        out.push(indent + "end loop;");
        break;
      }

      // No Ada `for` fits: step out to a while loop over a hoisted variable.
      ctx.diags.push(
        warning(`Ada backend: this for-loop is not an Ada 'for' (step ${Number.isNaN(step) ? "unknown" : step}, or the variable is written to); emitted as a while loop.`),
      );
      const cmp = step > 0 || Number.isNaN(step) ? (s.inclusive ? "<=" : "<") : s.inclusive ? ">=" : ">";
      out.push(indent + `${v} := ${emitExpr(s.start, ctx, 0)};`);
      out.push(indent + `while ${v} ${cmp} ${emitExpr(s.end, ctx, RELATIONAL_PREC + 1)} loop`);
      {
        const outerLabel = ctx.continueLabel;
        const label = containsContinue(s.body) ? `Continue_${++ctx.seq.label}` : null;
        ctx.continueLabel = label;
        emitSeq(s.body, inner, out, ctx, fn);
        if (label) out.push(inner + `<<${label}>> null;`);
        ctx.continueLabel = outerLabel;
        const bump = Number.isNaN(step) ? emitExpr(s.step, ctx, ADDING_PREC + 1) : String(Math.abs(step));
        out.push(inner + `${v} := ${v} ${step < 0 ? "-" : "+"} ${bump};`);
      }
      out.push(indent + "end loop;");
      break;
    }

    case "ForC": {
      // Ada has no three-clause for; the update moves to the end of the body.
      if (s.init) emitStmt(s.init, indent, out, ctx, fn);
      out.push(indent + `while ${s.cond ? condition(s.cond, ctx) : "True"} loop`);
      {
        const outerLabel = ctx.continueLabel;
        const label = containsContinue(s.body) ? `Continue_${++ctx.seq.label}` : null;
        ctx.continueLabel = label;
        const before = out.length;
        for (const st of s.body) emitStmt(st, inner, out, ctx, fn);
        // The label goes BEFORE the update: a `continue` must still run it.
        if (label) out.push(inner + `<<${label}>> null;`);
        if (s.update) emitStmt(s.update, inner, out, ctx, fn);
        if (out.length === before) out.push(inner + "null;");
        ctx.continueLabel = outerLabel;
      }
      out.push(indent + "end loop;");
      break;
    }

    case "Return":
      if (fn.isEntry) {
        // Main is a procedure, so a status cannot be returned — but it does not
        // have to be lost: Ada.Command_Line carries it, and returning from a
        // library-level procedure ends the program with it.
        const status = s.value;
        if (status && !(status.tag === "Literal" && status.value === "0")) {
          ctx.units.add("Ada.Command_Line");
          out.push(indent + `Set_Exit_Status (Exit_Status (${convert(status, { tag: "Int" }, ctx)}));`);
        }
        out.push(indent + "return;");
      } else if (fn.returnType.tag === "Void") {
        out.push(indent + "return;");
      } else if (s.value) {
        out.push(indent + `return ${convert(s.value, fn.returnType, ctx)};`);
      } else {
        ctx.diags.push(warning("Ada backend: a function must return a value; bare return left as-is."));
        out.push(indent + "return;");
      }
      break;

    case "Break":
      out.push(indent + "exit;");
      break;

    case "Continue":
      if (ctx.continueLabel) {
        out.push(indent + `goto ${ctx.continueLabel};`);
      } else {
        ctx.diags.push(warning("Ada backend: 'continue' outside a loop has no Ada form."));
        out.push(indent + "null;");
      }
      break;

    case "RawStmt":
      ctx.diags.push(warning(`Ada backend: unmodeled statement left as a comment — "${s.text}"`));
      out.push(indent + `-- TODO: ${s.text}`);
      break;
  }
}

/** A condition. C accepts any scalar; Ada wants a Boolean and nothing else. */
function condition(e: Expr, ctx: Ctx): string {
  const t = inferType(e, ctx);
  if (t.tag === "Bool" || t.tag === "Unknown" || t.tag === "Void") return emitExpr(e, ctx, 0);
  return `${emitExpr(e, ctx, RELATIONAL_PREC)} /= ${isFloatingType(t) ? "0.0" : "0"}`;
}

/* ----------------------------------------------------------- subprograms -- */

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

/** `function Factorial (N_In : Integer) return Integer`, without the `is`. */
function signature(fn: FunctionDecl, copied: Set<string>, ctx: Ctx): string {
  const params = fn.params
    .map((p) => `${adaName(p.name)}${copied.has(p.name) ? "_In" : ""} : ${typeName(p.type, ctx)}`)
    .join("; ");
  const head = fn.params.length > 0 ? `${adaName(fn.name)} (${params})` : adaName(fn.name);
  return fn.returnType.tag === "Void"
    ? `procedure ${head}`
    : `function ${head} return ${typeName(fn.returnType, ctx)}`;
}

interface Emitted {
  spec: string;
  body: string[];
}

function emitSubprogram(fn: FunctionDecl, ctx: Ctx, globals: Map<string, IRType>): Emitted {
  const env = new Map(globals);
  for (const p of fn.params) env.set(p.name, p.type);
  collectTypes(fn.body, env);
  const local: Ctx = { ...ctx, env };

  const plan = planBody(fn.body, fn.params, local);
  const sig = signature(fn, plan.copied, local);

  const body: string[] = [`${sig} is`];
  for (const d of plan.decls) body.push(INDENT + d);
  body.push("begin");
  emitSeq(fn.body, INDENT, body, local, { isEntry: false, returnType: fn.returnType });
  body.push(`end ${adaName(fn.name)};`);

  return { spec: `${sig};`, body };
}

/** Does any subprogram call one declared after it? Then all need specs. */
function callsForward(ir: Module): boolean {
  const index = new Map<string, number>();
  ir.body.forEach((top, i) => {
    if (top.tag === "FunctionDecl") index.set(top.name, i);
  });

  let forward = false;
  const scanExpr = (e: Expr, from: number): void => {
    switch (e.tag) {
      case "Call": {
        const target = index.get(e.callee);
        if (target !== undefined && target > from) forward = true;
        e.args.forEach((a) => scanExpr(a, from));
        break;
      }
      case "Binary":
        scanExpr(e.left, from);
        scanExpr(e.right, from);
        break;
      case "Unary":
        scanExpr(e.operand, from);
        break;
      case "Index":
        scanExpr(e.array, from);
        scanExpr(e.index, from);
        break;
      case "Conditional":
        scanExpr(e.cond, from);
        scanExpr(e.then, from);
        scanExpr(e.otherwise, from);
        break;
      case "Cast":
        scanExpr(e.expr, from);
        break;
      case "ArrayAlloc":
        if (e.size) scanExpr(e.size, from);
        break;
      default:
        break;
    }
  };
  const scan = (stmts: Stmt[], from: number): void => {
    for (const s of stmts) {
      switch (s.tag) {
        case "VarDecl":
          if (s.init) scanExpr(s.init, from);
          break;
        case "Assign":
          scanExpr(s.target, from);
          scanExpr(s.value, from);
          break;
        case "ExprStmt":
          scanExpr(s.expr, from);
          break;
        case "If":
          scanExpr(s.cond, from);
          scan(s.then, from);
          scan(s.otherwise ?? [], from);
          break;
        case "While":
        case "DoWhile":
          scanExpr(s.cond, from);
          scan(s.body, from);
          break;
        case "ForRange":
          scanExpr(s.start, from);
          scanExpr(s.end, from);
          scan(s.body, from);
          break;
        case "ForC":
          if (s.init) scan([s.init], from);
          if (s.cond) scanExpr(s.cond, from);
          if (s.update) scan([s.update], from);
          scan(s.body, from);
          break;
        case "Return":
          if (s.value) scanExpr(s.value, from);
          break;
        default:
          break;
      }
    }
  };

  ir.body.forEach((top, i) => {
    if (top.tag === "FunctionDecl") scan(top.body, i);
  });
  return forward;
}

/* ------------------------------------------------------------------ export -- */

export const adaBackend: Backend = {
  id: "ada",
  emit(ir: Module): EmitResult {
    const diags: Diagnostic[] = [];
    const globals = new Map<string, IRType>();
    const returns = new Map<string, IRType>();
    const known = new Set<string>();

    for (const top of ir.body) {
      if (top.tag === "GlobalVar") globals.set(top.name, top.type);
      else {
        returns.set(top.name, top.returnType);
        known.add(top.name);
      }
    }

    const ctx: Ctx = {
      env: globals,
      diags,
      returns,
      known,
      arrayTypes: new Map(),
      units: new Set(),
      prologue: new Set(),
      desugared: new Set(),
      continueLabel: null,
      seq: { label: 0, discard: 0 },
      imageSpaceWarned: false,
    };

    if (ir.body.length === 0) {
      return { code: "-- (nothing to translate)\n", diagnostics: diags };
    }

    // Globals first: a nested subprogram can only see what was declared above
    // it, and C's globals are visible to every function.
    const globalDecls: string[] = [];
    for (const top of ir.body) {
      if (top.tag !== "GlobalVar") continue;
      if (top.init && containsCall(top.init)) {
        diags.push(
          warning(`Ada backend: '${top.name}' is initialized by a call, which runs before the subprogram bodies are elaborated.`),
        );
      }
      globalDecls.push(
        declFor({ tag: "VarDecl", name: top.name, type: top.type, init: top.init }, true, ctx),
      );
    }

    const emitted: Emitted[] = [];
    let entry: FunctionDecl | null = null;
    for (const top of ir.body) {
      if (top.tag !== "FunctionDecl") continue;
      if (top.isEntry) {
        entry = top;
        continue;
      }
      emitted.push(emitSubprogram(top, ctx, globals));
    }

    // Main's own body, which supplies the rest of the declarative part.
    const mainDecls: string[] = [];
    const mainStmts: string[] = [];
    if (entry) {
      if (entry.params.length > 0) {
        diags.push(warning("Ada backend: main's parameters dropped — a library-level procedure takes none."));
      }
      const env = new Map(globals);
      collectTypes(entry.body, env);
      const local: Ctx = { ...ctx, env };
      const plan = planBody(entry.body, [], local);
      mainDecls.push(...plan.decls);

      let body = entry.body;
      const last = body[body.length - 1];
      if (last?.tag === "Return" && (!last.value || (last.value.tag === "Literal" && last.value.value === "0"))) {
        body = body.slice(0, -1);
      }
      emitSeq(body, INDENT, mainStmts, local, { isEntry: true, returnType: entry.returnType });
    } else {
      mainStmts.push(INDENT + "null;");
    }

    const lines: string[] = ["with Ada.Text_IO; use Ada.Text_IO;"];
    for (const unit of [...ctx.units].sort()) lines.push(`with ${unit}; use ${unit};`);
    lines.push("");
    lines.push("procedure Main is");

    for (const [name, element] of ctx.arrayTypes) {
      lines.push(INDENT + `type ${name} is array (Integer range <>) of ${element};`);
    }
    for (const d of globalDecls) lines.push(INDENT + d);
    if (emitted.length > 0 && callsForward(ir)) {
      // Ada needs a declaration before a use; C only needed a prototype.
      for (const e of emitted) lines.push(INDENT + e.spec);
      lines.push("");
    }
    emitted.forEach((e, i) => {
      if (i > 0) lines.push("");
      for (const l of e.body) lines.push(INDENT + l);
    });
    if (emitted.length > 0 && mainDecls.length > 0) lines.push("");
    for (const d of mainDecls) lines.push(INDENT + d);

    lines.push("begin");
    lines.push(...mainStmts);
    lines.push("end Main;");

    return { code: lines.join("\n").replace(/[ \t]+$/gm, "") + "\n", diagnostics: diags };
  },
};
