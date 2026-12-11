/**
 * RUST BACKEND  —  IR Module  ─▶  Rust source
 * =====================================================================
 * Rust is the first *statically typed* target, and that moves the hard parts
 * somewhere new. The Python backend could ignore types entirely; this one
 * cannot. Four things are specifically Rust's problem and all four are solved
 * here rather than in any frontend:
 *
 *  1. MUTABILITY IS PART OF THE DECLARATION. `let mut` on a binding that is
 *     never written to is a compiler warning; a plain `let` on one that is
 *     written to is a hard error. Neither is fixable later in the emit, so
 *     `collectMutations` walks the entire function body BEFORE a single line is
 *     written and answers one question per name: "is this ever a write target?"
 *     That same answer decides `mut n: i32` in the signature, because C
 *     reassigns its parameters freely and Rust has to be told in advance.
 *
 *  2. PARENTHESES. Rust's bitwise operators bind TIGHTER than its comparisons
 *     and C's bind looser, so `a & b == c` is `a & (b == c)` in C but
 *     `(a & b) == c` in Rust. Re-deriving from RS_PRECEDENCE is the only thing
 *     that keeps the meaning. Comparisons are also non-associative here, so a
 *     nested one is parenthesised instead of being left to chain.
 *
 *  3. CONDITIONS ARE `bool`, FULL STOP. `if (n)` means nothing in Rust, and
 *     `!n` on an integer is Rust's *bitwise* complement — that one would
 *     compile and quietly mean something else, which is the worst outcome
 *     available. Integral conditions become `n != 0`, integral `!n` becomes
 *     `n == 0`, and C's `~n` becomes Rust's `!n`.
 *
 *  4. INDICES ARE `usize`. C indexes with `int` and Rust refuses to, so a
 *     non-literal index gets `as usize`. It reads noisily; the alternative is
 *     output that does not build.
 *
 * Integer division needs NO rewrite here: Rust's `/` already truncates toward
 * zero when both operands are integers, exactly like C. Touching it would be
 * the bug.
 *
 * C's `char` maps to `u8`, not Rust's `char`, because C's char does arithmetic
 * (`c - '0'`) and a Unicode scalar value does not. The cost is paid at the one
 * place it shows: `%c` in a format string gets `as char` so it prints a
 * character rather than a number.
 */
import type { Backend, EmitResult } from "../core/pipeline";
import type { Expr, FunctionDecl, IRType, Module, Stmt } from "../core/ir";
import { T } from "../core/ir";
import { warning, type Diagnostic } from "../core/diagnostics";

const INDENT = "    ";

/* ------------------------------------------------------------------ types -- */

/** `null` means "no annotation can be written" — i.e. `Unknown`. */
function rustType(t: IRType): string | null {
  switch (t.tag) {
    case "Int":
      return "i32";
    case "Float":
      return "f32";
    case "Double":
      return "f64";
    case "Char":
      return "u8";
    case "Bool":
      return "bool";
    case "String":
      return "String";
    case "Void":
      return "()";
    case "Array": {
      const el = rustType(t.element);
      return el === null ? null : `Vec<${el}>`;
    }
    case "Unknown":
      return null;
  }
}

/** Rust value for a C declaration with no initializer (`int n;` → `let n = 0;`). */
function zeroFor(t: IRType): string {
  switch (t.tag) {
    case "Float":
    case "Double":
      return "0.0";
    case "Bool":
      return "false";
    case "String":
      return "String::new()";
    case "Array":
      return "Vec::new()";
    default:
      return "0";
  }
}

const isIntegral = (t: IRType): boolean => t.tag === "Int" || t.tag === "Char";
const isNumeric = (t: IRType): boolean =>
  isIntegral(t) || t.tag === "Float" || t.tag === "Double";

/* ------------------------------------------------------------ precedence -- */

/**
 * Rust's binding power, loosest first. Note where this parts company with C:
 * `|`, `^` and `&` sit TIGHTER than the comparisons, not looser.
 */
const RS_PRECEDENCE: Record<string, number> = {
  "||": 1, "&&": 2,
  "==": 3, "!=": 3, "<": 3, "<=": 3, ">": 3, ">=": 3,
  "|": 4, "^": 5, "&": 6,
  "<<": 7, ">>": 7,
  "+": 8, "-": 8,
  "*": 9, "/": 9, "%": 9,
};

const AS_PREC = 10;
const UNARY_PREC = 11;
const ATOM_PREC = 99;

const COMPARISONS = ["==", "!=", "<", "<=", ">", ">="];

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

/** Widest of two arithmetic types, C's usual-conversions in miniature. */
function wider(a: IRType, b: IRType): IRType {
  const rank = (t: IRType) =>
    t.tag === "Double" ? 3 : t.tag === "Float" ? 2 : isIntegral(t) ? 1 : 0;
  if (rank(a) === 0 || rank(b) === 0) return rank(a) >= rank(b) ? a : b;
  return rank(a) >= rank(b) ? a : b;
}

/**
 * Enough inference to answer the three questions this backend actually asks:
 * is a condition already a bool, is an operand integral, and what does an
 * index expression index into.
 */
function exprType(e: Expr, env: TypeEnv): IRType {
  switch (e.tag) {
    case "Literal":
      switch (e.kind) {
        case "int":
          return T.Int;
        case "float":
          return T.Double;
        case "string":
          return T.String;
        case "char":
          return T.Char;
        case "bool":
          return T.Bool;
      }
      return T.Unknown;
    case "Identifier":
      return env.get(e.name) ?? T.Unknown;
    case "Binary":
      if (COMPARISONS.includes(e.op) || e.op === "&&" || e.op === "||") return T.Bool;
      if (e.op === "<<" || e.op === ">>") return exprType(e.left, env);
      return wider(exprType(e.left, env), exprType(e.right, env));
    case "Unary":
      return e.op === "!" ? T.Bool : exprType(e.operand, env);
    case "Index": {
      const arr = exprType(e.array, env);
      return arr.tag === "Array" ? arr.element : T.Unknown;
    }
    case "Conditional": {
      const t = exprType(e.then, env);
      return t.tag === "Unknown" ? exprType(e.otherwise, env) : t;
    }
    case "Cast":
      return e.to;
    case "ArrayAlloc":
      return T.Array(e.element);
    case "Call":
      switch (e.callee) {
        case "strlen":
          return T.Int;
        case "sqrt":
        case "pow":
        case "fabs":
          return T.Double;
        case "abs":
          return T.Int;
        default:
          return T.Unknown;
      }
    case "RawExpr":
      return T.Unknown;
  }
}

/* ------------------------------------------------------ mutability pass -- */

/** The name a write lands on: `a` for `a`, `a[i]` and `a[i][j]`. */
function rootName(e: Expr): string | null {
  switch (e.tag) {
    case "Identifier":
      return e.name;
    case "Index":
      return rootName(e.array);
    default:
      return null;
  }
}

const SCANF_LIKE = new Set(["scanf", "fscanf", "sscanf"]);

/**
 * Every name this body ever writes to. Run once per function, before emitting,
 * because `let` vs `let mut` and `n: i32` vs `mut n: i32` are decided at the
 * declaration and cannot be revised once the line is out.
 */
function collectMutations(stmts: Stmt[], out: Set<string>): void {
  const scanExpr = (e: Expr): void => {
    switch (e.tag) {
      case "Unary": {
        // `i++` as a *value*; the statement form was already lowered to `+=`.
        if (e.op === "++" || e.op === "--") {
          const n = rootName(e.operand);
          if (n) out.add(n);
        }
        scanExpr(e.operand);
        break;
      }
      case "Binary":
        scanExpr(e.left);
        scanExpr(e.right);
        break;
      case "Call":
        // `scanf("%d", &n)` writes to n — the frontend dropped the `&`.
        if (SCANF_LIKE.has(e.callee)) {
          for (const a of e.args.slice(1)) {
            const n = rootName(a);
            if (n) out.add(n);
          }
        }
        for (const a of e.args) scanExpr(a);
        break;
      case "Index":
        scanExpr(e.array);
        scanExpr(e.index);
        break;
      case "Conditional":
        scanExpr(e.cond);
        scanExpr(e.then);
        scanExpr(e.otherwise);
        break;
      case "Cast":
        scanExpr(e.expr);
        break;
      case "ArrayAlloc":
        if (e.size) scanExpr(e.size);
        break;
      default:
        break;
    }
  };

  for (const s of stmts) {
    switch (s.tag) {
      case "Assign": {
        const n = rootName(s.target);
        if (n) out.add(n);
        scanExpr(s.target);
        scanExpr(s.value);
        break;
      }
      case "VarDecl":
        if (s.init) scanExpr(s.init);
        break;
      case "ExprStmt":
        scanExpr(s.expr);
        break;
      case "If":
        scanExpr(s.cond);
        collectMutations(s.then, out);
        if (s.otherwise) collectMutations(s.otherwise, out);
        break;
      case "While":
      case "DoWhile":
        scanExpr(s.cond);
        collectMutations(s.body, out);
        break;
      case "ForRange":
        scanExpr(s.start);
        scanExpr(s.end);
        collectMutations(s.body, out);
        break;
      case "ForC":
        if (s.init) collectMutations([s.init], out);
        if (s.cond) scanExpr(s.cond);
        if (s.update) collectMutations([s.update], out);
        collectMutations(s.body, out);
        break;
      case "Return":
        if (s.value) scanExpr(s.value);
        break;
      default:
        break;
    }
  }
}

/* ------------------------------------------------------------------ ctx -- */

interface Ctx {
  env: TypeEnv;
  mutated: Set<string>;
  /** Names bound locally, so a global's renaming is not applied to a shadow. */
  locals: Set<string>;
  /** Global name → Rust `static` name (SCREAMING_SNAKE, as rustc expects). */
  globals: Map<string, string>;
  diags: Diagnostic[];
  seen: Set<string>;
  /** Inside `fn main`, where a returned value has nowhere to go. */
  inEntry: boolean;
  /** The enclosing function's return type, for coercing `return`. */
  returns: IRType;
}

/** One diagnostic per distinct cause; the same cause repeated is noise. */
function once(ctx: Ctx, key: string, message: string): void {
  if (ctx.seen.has(key)) return;
  ctx.seen.add(key);
  ctx.diags.push(warning(message));
}

const screaming = (name: string): string =>
  name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase();

/**
 * C has no idea that `match`, `type`, `move` or `dyn` mean anything, and a C
 * program is free to name a variable after any of them. Rust's raw-identifier
 * syntax takes almost all of them verbatim; the handful it refuses get a
 * trailing underscore instead.
 */
const RUST_KEYWORDS = new Set([
  "as", "async", "await", "become", "box", "break", "const", "continue", "crate",
  "do", "dyn", "else", "enum", "extern", "false", "final", "fn", "for", "if",
  "impl", "in", "let", "loop", "macro", "match", "mod", "move", "mut", "override",
  "priv", "pub", "ref", "return", "Self", "self", "static", "struct", "super",
  "trait", "true", "try", "type", "typeof", "union", "unsafe", "unsized", "use",
  "virtual", "where", "while", "yield",
]);

/** Raw identifiers cover everything except these four. */
const NO_RAW_FORM = new Set(["crate", "self", "Self", "super"]);

function ident(name: string): string {
  if (!RUST_KEYWORDS.has(name)) return name;
  return NO_RAW_FORM.has(name) ? `${name}_` : `r#${name}`;
}

/* ----------------------------------------------------------- expressions -- */

/** `min` is the precedence the surrounding context demands; below it, wrap. */
function emitExpr(e: Expr, ctx: Ctx, min = 0): string {
  const wrap = (text: string, prec: number) => (prec < min ? `(${text})` : text);

  switch (e.tag) {
    case "Literal":
      switch (e.kind) {
        case "bool":
          return e.value;
        case "char":
          // C's 'a' is a byte, and so is Rust's b'a'.
          return `b${e.value}`;
        case "string":
          return `${e.value}.to_string()`;
        case "float":
          // Rust needs a decimal point to infer a float: `1e9` is fine, `1.` is not.
          return /[.eE]/.test(e.value) ? e.value : `${e.value}.0`;
        default:
          return e.value;
      }

    case "Identifier": {
      if (e.name === "NULL") {
        once(ctx, "null", "Rust backend: `NULL` has no Rust equivalent; emitted `0`.");
        return "0";
      }
      if (!ctx.locals.has(e.name)) {
        const renamed = ctx.globals.get(e.name);
        if (renamed) return renamed;
      }
      return ident(e.name);
    }

    case "Binary": {
      if (e.op === "&&" || e.op === "||") {
        const prec = RS_PRECEDENCE[e.op];
        const text = `${boolExpr(e.left, ctx, prec)} ${e.op} ${boolExpr(e.right, ctx, prec + 1)}`;
        return wrap(text, prec);
      }
      const prec = RS_PRECEDENCE[e.op] ?? ATOM_PREC;
      // Comparisons don't chain in Rust, so a nested one is forced into parens.
      const leftMin = COMPARISONS.includes(e.op) ? prec + 1 : prec;
      // C promoted the operands for us; Rust mixes no numeric types silently,
      // so the promotion has to be written out. Shifts are exempt: Rust is
      // happy to shift an i32 by an i32.
      const want = e.op === "<<" || e.op === ">>" ? null : commonType(e.left, e.right, e.op, ctx);
      const left = want ? emitAs(e.left, want, ctx, leftMin) : emitExpr(e.left, ctx, leftMin);
      const right = want ? emitAs(e.right, want, ctx, prec + 1) : emitExpr(e.right, ctx, prec + 1);
      return wrap(`${left} ${e.op} ${right}`, prec);
    }

    case "Unary": {
      if (!e.prefix || e.op === "++" || e.op === "--") {
        once(
          ctx,
          "incdec",
          `Rust backend: '${e.op}' used as a value has no Rust form; the operand is emitted without it.`,
        );
        return emitExpr(e.operand, ctx, min);
      }
      if (e.op === "!") {
        // `!` on an integer is Rust's BITWISE not. C meant "== 0".
        const t = exprType(e.operand, ctx.env);
        if (t.tag !== "Bool") {
          if (t.tag === "Unknown") {
            once(ctx, "not-unknown", "Rust backend: `!x` on a value of unknown type was read as C's `x == 0`.");
          }
          const prec = RS_PRECEDENCE["=="];
          return wrap(`${emitExpr(e.operand, ctx, prec + 1)} == 0`, prec);
        }
        return wrap(`!${emitExpr(e.operand, ctx, UNARY_PREC)}`, UNARY_PREC);
      }
      if (e.op === "~") {
        // Rust spells bitwise complement `!`.
        return wrap(`!${emitExpr(e.operand, ctx, UNARY_PREC)}`, UNARY_PREC);
      }
      if (e.op === "+") {
        return emitExpr(e.operand, ctx, min); // Rust has no unary plus.
      }
      return wrap(`${e.op}${emitExpr(e.operand, ctx, UNARY_PREC)}`, UNARY_PREC);
    }

    case "Index":
      return `${emitExpr(e.array, ctx, ATOM_PREC)}[${indexExpr(e.index, ctx)}]`;

    case "Conditional": {
      // Rust's `if` is an expression, which is exactly C's ternary. It is
      // wrapped whenever it sits inside another expression: a bare `if` in
      // operand position reads as a statement to Rust's parser.
      const want = commonType(e.then, e.otherwise, "?", ctx);
      return wrap(
        `if ${boolExpr(e.cond, ctx, 0)} { ${emitAs(e.then, want, ctx, 0)} } else { ${emitAs(e.otherwise, want, ctx, 0)} }`,
        0,
      );
    }

    case "ArrayAlloc": {
      const el = rustType(e.element) ?? "i32";
      const zero = zeroFor(e.element);
      if (!e.size) return "Vec::new()";
      if (e.size.tag === "Literal" && e.size.kind === "int") {
        return `[${zero}; ${e.size.value}]`;
      }
      // A runtime length can only be a Vec; `vec!` wants a usize count.
      return `vec![${zero}; ${indexExpr(e.size, ctx)}] as Vec<${el}>`;
    }

    case "Cast": {
      const target = rustType(e.to);
      if (target === null || e.to.tag === "Void") {
        once(ctx, "cast-unknown", "Rust backend: a pointer/unknown cast was dropped — it says nothing Rust can act on.");
        return emitExpr(e.expr, ctx, min);
      }
      if (e.to.tag === "Bool") {
        // C's `(bool)x` is "x is non-zero"; Rust has no numeric→bool cast.
        const prec = RS_PRECEDENCE["!="];
        return wrap(`${emitExpr(e.expr, ctx, prec + 1)} != 0`, prec);
      }
      if (e.to.tag === "String") {
        once(ctx, "cast-string", "Rust backend: a cast to a string type has no `as` form; emitted `.to_string()`.");
        return `${emitExpr(e.expr, ctx, ATOM_PREC)}.to_string()`;
      }
      // `as` truncates float→int toward zero, like C.
      return wrap(`${emitExpr(e.expr, ctx, AS_PREC)} as ${target}`, AS_PREC);
    }

    case "Call":
      return emitCallExpr(e, ctx);

    case "RawExpr":
      return e.text;
  }
}

/** An index or length: Rust wants `usize`, C handed us an `i32`. */
function indexExpr(e: Expr, ctx: Ctx): string {
  if (e.tag === "Literal" && e.kind === "int") return e.value; // infers usize
  const t = exprType(e, ctx.env);
  if (t.tag === "Unknown") {
    once(ctx, "index-unknown", "Rust backend: an index of unknown type was cast with `as usize`.");
  }
  return `${emitExpr(e, ctx, AS_PREC)} as usize`;
}

/**
 * A numeric literal takes its type from its neighbour in Rust, so it never
 * forces a conversion on the other operand.
 */
const adaptive = (e: Expr): boolean =>
  e.tag === "Literal" && (e.kind === "int" || e.kind === "float");

/** The type C would have promoted both operands of `op` to. */
function commonType(left: Expr, right: Expr, op: string, ctx: Ctx): IRType {
  const lt = exprType(left, ctx.env);
  const rt = exprType(right, ctx.env);

  let want: IRType;
  if (adaptive(left) && !adaptive(right)) want = rt;
  else if (adaptive(right) && !adaptive(left)) want = lt;
  else want = wider(lt, rt);

  // `&`, `|` and `^` have no float form in either language, and a Rust `bool`
  // cannot take part in arithmetic at all.
  if (["&", "|", "^"].includes(op) && !isIntegral(want)) return T.Int;
  if (want.tag === "Bool" && op !== "?") return T.Int;
  return want;
}

/**
 * Emit `e` where a value of type `want` is required, writing out the
 * conversion C performed implicitly. This is the single biggest difference
 * from the Python backend: `int x = 3.9;` needs no cast in C and needs
 * `as i32` here, and `double d = 7.0 / 2;` needs the `2` to become `2.0`
 * because Rust will not divide an `f64` by an `{integer}`.
 */
function emitAs(e: Expr, want: IRType, ctx: Ctx, min = 0): string {
  const t = exprType(e, ctx.env);
  const target = rustType(want);

  if (want.tag === "Bool") return boolExpr(e, ctx, min);
  if (target === null || !isNumeric(want) || t.tag === "Unknown") {
    return emitExpr(e, ctx, min);
  }

  // A literal just takes the type it is asked for — except that an integer
  // literal is not a float literal, and Rust is strict about which is which.
  if (e.tag === "Literal" && e.kind === "int" && !isIntegral(want)) {
    return /[.eE]/.test(e.value) ? e.value : `${e.value}.0`;
  }
  if (adaptive(e) && isNumeric(t)) return emitExpr(e, ctx, min);
  if (t.tag === want.tag) return emitExpr(e, ctx, min);

  // Everything else is a real conversion: `as` truncates float→int toward
  // zero, which is exactly what C's assignment did.
  const text = `${emitExpr(e, ctx, AS_PREC)} as ${target}`;
  return AS_PREC < min ? `(${text})` : text;
}

/** A condition slot. C allows any scalar here; Rust allows only `bool`. */
function boolExpr(e: Expr, ctx: Ctx, min = 0): string {
  const t = exprType(e, ctx.env);
  if (t.tag === "Bool") return emitExpr(e, ctx, min);
  if (isNumeric(t) || t.tag === "Unknown") {
    if (t.tag === "Unknown") {
      once(ctx, "cond-unknown", "Rust backend: a condition of unknown type was read as C's `!= 0`.");
    }
    const prec = RS_PRECEDENCE["!="];
    const text = `${emitExpr(e, ctx, prec + 1)} != 0`;
    return prec < min ? `(${text})` : text;
  }
  return emitExpr(e, ctx, min);
}

/* ------------------------------------------------------------ intrinsics -- */

interface Conversion {
  /** The `{...}` to place in the Rust format string. */
  placeholder: string;
  /** `%c` prints a character, but the value is a `u8`. */
  asChar: boolean;
}

/** One `%` conversion → one Rust placeholder. Returns where parsing stopped. */
function convertSpec(inner: string, start: number, ctx: Ctx): { conv: Conversion; next: number } {
  let j = start + 1;
  let flags = "";
  while (j < inner.length && /[-+ 0#]/.test(inner[j])) {
    flags += inner[j];
    j++;
  }
  let width = "";
  while (j < inner.length && /[0-9*]/.test(inner[j])) {
    width += inner[j];
    j++;
  }
  let precision = "";
  if (inner[j] === ".") {
    j++;
    while (j < inner.length && /[0-9*]/.test(inner[j])) {
      precision += inner[j];
      j++;
    }
  }
  while (j < inner.length && /[hlLqjzt]/.test(inner[j])) j++;
  const conv = inner[j] ?? "";

  if (width.includes("*") || precision.includes("*")) {
    once(ctx, "star-width", "Rust backend: a `*` width/precision taken from an argument was dropped.");
    width = width.replace(/\*/g, "");
    precision = precision.replace(/\*/g, "");
  }

  const typeChar =
    conv === "x" ? "x" :
    conv === "X" ? "X" :
    conv === "o" ? "o" :
    conv === "e" ? "e" :
    conv === "E" ? "E" :
    conv === "p" ? "p" :
    "";

  if (conv === "p") {
    once(ctx, "fmt-p", "Rust backend: `%p` has no pointer to print; emitted `{:p}` against the value itself.");
  }
  if (/[fFgG]/.test(conv) && !precision) {
    once(
      ctx,
      "fmt-float",
      "Rust backend: C's `%f` prints 6 decimals by default; Rust's `{}` prints the shortest exact form.",
    );
  }

  let spec = "";
  if (flags.includes("-")) spec += "<";
  if (flags.includes("+")) spec += "+";
  if (flags.includes("#")) spec += "#";
  if (flags.includes("0") && !flags.includes("-")) spec += "0";
  spec += width;
  if (precision) spec += `.${precision}`;
  spec += typeChar;

  return {
    conv: { placeholder: spec ? `{:${spec}}` : "{}", asChar: conv === "c" },
    next: j,
  };
}

/**
 * `printf("%d items\n", n)` → `println!("{} items", n)`.
 * The trailing newline is what chooses `println!` over `print!`, because
 * Rust's macro supplies one and C's format string carried it.
 */
function emitPrintf(fmtLiteral: string, argExprs: Expr[], ctx: Ctx): string {
  const inner = fmtLiteral.slice(1, -1);
  let body = "";
  let argIndex = 0;
  const args: string[] = [];

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "\\") {
      body += ch + (inner[i + 1] ?? "");
      i++;
      continue;
    }
    if (ch === "{" || ch === "}") {
      body += ch + ch; // Rust's own brace escaping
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

    const { conv, next } = convertSpec(inner, i, ctx);
    body += conv.placeholder;
    const arg = argExprs[argIndex];
    if (arg) {
      args.push(conv.asChar ? `${emitExpr(arg, ctx, AS_PREC)} as char` : emitExpr(arg, ctx, 0));
    }
    argIndex++;
    i = next;
  }

  // Any arguments the format string never consumed still have to go somewhere.
  for (let k = argIndex; k < argExprs.length; k++) {
    once(ctx, "extra-args", "Rust backend: more printf arguments than conversions; the extras were appended.");
    body += " {}";
    args.push(emitExpr(argExprs[k], ctx, 0));
  }

  let macro = "print";
  if (body.endsWith("\\n")) {
    body = body.slice(0, -2);
    macro = "println";
  } else {
    once(ctx, "no-flush", "Rust backend: `print!` does not flush stdout; C's `printf` is line-buffered on a terminal.");
  }

  const tail = args.length ? `, ${args.join(", ")}` : "";
  return `${macro}!("${body}"${tail})`;
}

/** `scanf("%d", &n)` → the stdin read that fills `n`. Several lines. */
function emitScanf(fmtLiteral: string, targets: Expr[], ctx: Ctx): string[] {
  once(
    ctx,
    "scanf",
    "Rust backend: `scanf` became a stdin read with `.unwrap()`; C's return value was never checked either, but real Rust would handle the error.",
  );

  const lines = [
    "let mut input_line = String::new();",
    "std::io::stdin().read_line(&mut input_line).unwrap();",
  ];

  if (targets.length === 1) {
    lines.push(`${emitExpr(targets[0], ctx, ATOM_PREC)} = input_line.trim().parse().unwrap();`);
    return lines;
  }
  lines.push("let mut fields = input_line.trim().split_whitespace();");
  for (const t of targets) {
    lines.push(`${emitExpr(t, ctx, ATOM_PREC)} = fields.next().unwrap().parse().unwrap();`);
  }
  return lines;
}

/** Calls that are statements in their own right; they may emit several lines. */
function emitCallStmt(e: Expr & { tag: "Call" }, ctx: Ctx): string[] {
  const fmt =
    e.args[0]?.tag === "Literal" && e.args[0].kind === "string" ? e.args[0].value : null;

  if (e.callee === "printf" && fmt) return [emitPrintf(fmt, e.args.slice(1), ctx) + ";"];
  if (SCANF_LIKE.has(e.callee) && fmt && e.args.length > 1) {
    return emitScanf(fmt, e.args.slice(1), ctx);
  }
  return [emitCallExpr(e, ctx) + ";"];
}

/** Calls used for their value. */
function emitCallExpr(e: Expr & { tag: "Call" }, ctx: Ctx): string {
  const args = e.args.map((a) => emitExpr(a, ctx, 0));
  const first = e.args[0];

  switch (e.callee) {
    case "puts":
      if (first?.tag === "Literal" && first.kind === "string") {
        const text = first.value.slice(1, -1).replace(/\{/g, "{{").replace(/\}/g, "}}");
        return `println!("${text}")`;
      }
      return `println!("{}", ${args[0] ?? '""'})`;

    case "printf":
      if (first?.tag === "Literal" && first.kind === "string") {
        return emitPrintf(first.value, e.args.slice(1), ctx);
      }
      once(ctx, "printf-dynamic", "Rust backend: `printf` with a non-literal format cannot become a `println!` — Rust's format string must be a literal.");
      return `println!("{}", ${args.join(", ")})`;

    case "strlen":
      return `${emitExpr(e.args[0] ?? { tag: "RawExpr", text: '""' }, ctx, ATOM_PREC)}.len()`;

    case "abs":
    case "fabs":
      return `${emitExpr(e.args[0] ?? { tag: "RawExpr", text: "0" }, ctx, ATOM_PREC)}.abs()`;

    case "sqrt":
      return `(${args[0] ?? "0.0"} as f64).sqrt()`;

    case "pow":
      return `(${args[0] ?? "0.0"} as f64).powf(${args[1] ?? "0.0"} as f64)`;

    case "malloc":
    case "calloc":
    case "free":
      once(ctx, "alloc", `Rust backend: '${e.callee}' dropped — ownership handles this, and the IR has no pointer to allocate.`);
      return "0";

    default:
      return `${ident(e.callee)}(${args.join(", ")})`;
  }
}

/* ------------------------------------------------------------- statements -- */

function emitBlock(stmts: Stmt[], indent: string, out: string[], ctx: Ctx): void {
  for (const s of stmts) emitStmt(s, indent, out, ctx);
}

/** Constant-fold `end ± 1` so an inclusive bound reads `6`, not `5 + 1`. */
function shiftBound(end: Expr, by: number, ctx: Ctx): string {
  if (end.tag === "Literal" && end.kind === "int" && /^-?\d+$/.test(end.value)) {
    return String(Number(end.value) + by);
  }
  const text = emitExpr(end, ctx, RS_PRECEDENCE["+"]);
  return by > 0 ? `${text} + ${by}` : `${text} - ${Math.abs(by)}`;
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

function letKeyword(name: string, ctx: Ctx): string {
  return ctx.mutated.has(name) ? "let mut" : "let";
}

/** `int a[5]` and `int a[n]` want different Rust types, so this decides both. */
function declareVar(s: Stmt & { tag: "VarDecl" }, ctx: Ctx): string {
  const kw = letKeyword(s.name, ctx);

  if (s.type.tag === "Array") {
    const el = rustType(s.type.element) ?? "i32";
    if (s.init?.tag === "ArrayAlloc") {
      if (!s.init.size) return `${kw} ${ident(s.name)}: Vec<${el}> = Vec::new();`;
      if (s.init.size.tag === "Literal" && s.init.size.kind === "int") {
        const n = s.init.size.value;
        return `${kw} ${ident(s.name)}: [${el}; ${n}] = [${zeroFor(s.type.element)}; ${n}];`;
      }
      return `${kw} ${ident(s.name)}: Vec<${el}> = vec![${zeroFor(s.type.element)}; ${indexExpr(s.init.size, ctx)}];`;
    }
    if (s.init) {
      once(
        ctx,
        "array-init",
        "Rust backend: C's brace initializer lists are not modeled in the IR, so only the first element survived.",
      );
      return `${kw} ${ident(s.name)}: Vec<${el}> = vec![${emitExpr(s.init, ctx, 0)}];`;
    }
    return `${kw} ${ident(s.name)}: Vec<${el}> = Vec::new();`;
  }

  const annotation = rustType(s.type);
  if (annotation === null) {
    // The brief's preferred shape for Unknown: let inference do it.
    if (s.init) return `${kw} ${ident(s.name)} = ${emitExpr(s.init, ctx, 0)};`;
    once(ctx, "unknown-decl", `Rust backend: '${s.name}' has an unknown type and no initializer; emitted \`i32\`.`);
    return `${kw} ${ident(s.name)}: i32 = 0;`;
  }
  const value = s.init ? emitAs(s.init, s.type, ctx, 0) : zeroFor(s.type);
  return `${kw} ${ident(s.name)}: ${annotation} = ${value};`;
}

function emitStmt(s: Stmt, indent: string, out: string[], ctx: Ctx): void {
  const inner = indent + INDENT;

  switch (s.tag) {
    case "VarDecl":
      ctx.env.set(s.name, s.type);
      ctx.locals.add(s.name);
      out.push(indent + declareVar(s, ctx));
      break;

    case "Assign": {
      const target = emitExpr(s.target, ctx, ATOM_PREC);
      // `x = <double>` on an `i32` is implicit in C and a cast in Rust.
      const want = exprType(s.target, ctx.env);
      out.push(indent + `${target} ${s.op} ${emitAs(s.value, want, ctx, 0)};`);
      break;
    }

    case "ExprStmt":
      if (s.expr.tag === "Call") {
        for (const line of emitCallStmt(s.expr, ctx)) out.push(indent + line);
      } else {
        out.push(indent + emitExpr(s.expr, ctx, 0) + ";");
      }
      break;

    case "If": {
      out.push(indent + `if ${boolExpr(s.cond, ctx, 0)} {`);
      emitBlock(s.then, inner, out, ctx);
      let otherwise = s.otherwise;
      // `else { if … }` is `else if` for as long as the chain runs.
      while (otherwise && otherwise.length === 1 && otherwise[0].tag === "If") {
        const chained = otherwise[0];
        out.push(indent + `} else if ${boolExpr(chained.cond, ctx, 0)} {`);
        emitBlock(chained.then, inner, out, ctx);
        otherwise = chained.otherwise;
      }
      if (otherwise && otherwise.length > 0) {
        out.push(indent + "} else {");
        emitBlock(otherwise, inner, out, ctx);
      }
      out.push(indent + "}");
      break;
    }

    case "While":
      out.push(indent + `while ${boolExpr(s.cond, ctx, 0)} {`);
      emitBlock(s.body, inner, out, ctx);
      out.push(indent + "}");
      break;

    case "DoWhile":
      // Rust has no do-while; `loop` with a trailing guard keeps the condition.
      out.push(indent + "loop {");
      emitBlock(s.body, inner, out, ctx);
      out.push(inner + `if !${parenthesise(boolExpr(s.cond, ctx, UNARY_PREC))} {`);
      out.push(inner + INDENT + "break;");
      out.push(inner + "}");
      out.push(indent + "}");
      break;

    case "ForRange": {
      ctx.env.set(s.varName, T.Int);
      ctx.locals.add(s.varName);
      const step = s.step.tag === "Literal" ? Number(s.step.value) : 1;
      if (s.step.tag !== "Literal") {
        once(ctx, "for-step", "Rust backend: a non-constant loop step was treated as 1.");
      }
      const magnitude = Math.abs(step) || 1;

      let range: string;
      if (step > 0) {
        const start = emitExpr(s.start, ctx, ATOM_PREC);
        const end = emitExpr(s.end, ctx, ATOM_PREC);
        range = `${start}..${s.inclusive ? "=" : ""}${end}`;
        if (magnitude !== 1) range = `(${range}).step_by(${magnitude})`;
      } else {
        // Descending: Rust ranges only count up, so count up and reverse.
        const low = s.inclusive ? emitExpr(s.end, ctx, ATOM_PREC) : shiftBound(s.end, 1, ctx);
        const high = emitExpr(s.start, ctx, ATOM_PREC);
        range = `(${low}..=${high}).rev()`;
        if (magnitude !== 1) range += `.step_by(${magnitude})`;
      }

      out.push(indent + `for ${ident(s.varName)} in ${range} {`);
      if (ctx.mutated.has(s.varName)) {
        // Rust's loop binding is immutable, and reassigning it would not move
        // the iterator along the way C's counter does.
        once(
          ctx,
          "for-var-mut",
          `Rust backend: the loop variable '${s.varName}' is assigned to in the body; Rust's \`for\` binding is per-iteration, so the assignment no longer affects the iteration.`,
        );
        out.push(inner + `let mut ${ident(s.varName)} = ${ident(s.varName)};`);
      }
      emitBlock(s.body, inner, out, ctx);
      out.push(indent + "}");
      break;
    }

    case "ForC": {
      // Rust has no C-style for: init, then a while with the update last.
      if (s.init) emitStmt(s.init, indent, out, ctx);
      out.push(indent + `while ${s.cond ? boolExpr(s.cond, ctx, 0) : "true"} {`);
      emitBlock(s.body, inner, out, ctx);
      if (s.update) emitStmt(s.update, inner, out, ctx);
      out.push(indent + "}");
      if (s.update && containsContinue(s.body)) {
        ctx.diags.push(
          warning("Rust backend: `continue` in this for-loop skips the update — the loop may not terminate."),
        );
      }
      break;
    }

    case "Return":
      if (ctx.inEntry) {
        // `fn main()` returns `()`; the value has nowhere to go.
        if (s.value) {
          once(ctx, "main-return", "Rust backend: `main`'s return value was dropped — Rust's `fn main()` returns `()`.");
        }
        out.push(indent + "return;");
      } else {
        out.push(indent + (s.value ? `return ${emitAs(s.value, ctx.returns, ctx, 0)};` : "return;"));
      }
      break;

    case "Break":
      out.push(indent + "break;");
      break;

    case "Continue":
      out.push(indent + "continue;");
      break;

    case "RawStmt":
      out.push(indent + `// TODO: ${s.text}`); // visibly flags what's unmodeled
      break;

    default: {
      // Exhaustiveness: a new IR statement must be handled, not guessed at.
      const unhandled: never = s;
      ctx.diags.push(warning(`Rust backend: unhandled IR statement ${JSON.stringify(unhandled)}`));
      break;
    }
  }
}

const parenthesise = (text: string): string =>
  /^\(.*\)$/.test(text) || /^[A-Za-z_][\w.]*$/.test(text) ? text : `(${text})`;

/* --------------------------------------------------------------- functions -- */

function emitFunction(fn: FunctionDecl, out: string[], diags: Diagnostic[], base: Ctx): void {
  const env: TypeEnv = new Map(base.env);
  const mutated = new Set<string>();
  collectMutations(fn.body, mutated);
  const locals = new Set<string>();

  for (const p of fn.params) {
    env.set(p.name, p.type);
    locals.add(p.name);
  }
  collectTypes(fn.body, env);

  const ctx: Ctx = {
    env,
    mutated,
    locals,
    globals: base.globals,
    diags,
    seen: base.seen,
    inEntry: fn.isEntry === true,
    returns: fn.returnType,
  };

  if (fn.isEntry) {
    out.push("fn main() {");
  } else {
    const params = fn.params.map((p) => {
      const t = rustType(p.type);
      if (t === null) {
        diags.push(warning(`Rust backend: parameter '${p.name}' of ${fn.name} has an unknown type; assumed \`i32\`.`));
      }
      // C reassigns parameters; Rust needs `mut` in the pattern to allow it.
      return `${mutated.has(p.name) ? "mut " : ""}${ident(p.name)}: ${t ?? "i32"}`;
    });
    const ret = fn.returnType.tag === "Void" ? "" : ` -> ${rustType(fn.returnType) ?? "i32"}`;
    if (fn.returnType.tag === "Unknown") {
      diags.push(warning(`Rust backend: ${fn.name} has an unknown return type; assumed \`i32\`.`));
    }
    out.push(`fn ${ident(fn.name)}(${params.join(", ")})${ret} {`);
  }

  // A trailing `return x;` is a tail expression in Rust, and clippy says so.
  const body = [...fn.body];
  const last = body[body.length - 1];
  let tail: Expr | undefined;
  if (last?.tag === "Return") {
    body.pop();
    if (!fn.isEntry && last.value && fn.returnType.tag !== "Void") tail = last.value;
  }

  emitBlock(body, INDENT, out, ctx);
  if (tail) out.push(INDENT + emitAs(tail, fn.returnType, ctx, 0));
  out.push("}");
}

/* ------------------------------------------------------------------ export -- */

export const rustBackend: Backend = {
  id: "rust",
  emit(ir: Module): EmitResult {
    const out: string[] = [];
    const diags: Diagnostic[] = [];
    const globalEnv: TypeEnv = new Map();
    const globalNames = new Map<string, string>();
    const seen = new Set<string>();

    for (const top of ir.body) {
      if (top.tag === "GlobalVar") {
        globalEnv.set(top.name, top.type);
        globalNames.set(top.name, screaming(top.name));
      }
    }

    const base: Ctx = {
      env: globalEnv,
      mutated: new Set(),
      locals: new Set(),
      globals: globalNames,
      diags,
      seen,
      inEntry: false,
      returns: T.Void,
    };

    // Which globals are written to anywhere decides whether Rust can take them
    // as a plain `static` at all — a mutable one needs `unsafe` at every use.
    const globalWrites = new Set<string>();
    for (const top of ir.body) {
      if (top.tag === "FunctionDecl") collectMutations(top.body, globalWrites);
    }

    for (const top of ir.body) {
      if (top.tag !== "GlobalVar") continue;
      const name = globalNames.get(top.name) ?? top.name;
      const annotation = rustType(top.type) ?? "i32";
      const value = top.init ? emitExpr(top.init, base, 0) : zeroFor(top.type);
      if (globalWrites.has(top.name)) {
        diags.push(
          warning(`Rust backend: global '${top.name}' is assigned to; Rust needs \`static mut\` and \`unsafe\` at every use, so it is emitted as an immutable \`static\`.`),
        );
      }
      out.push(`static ${name}: ${annotation} = ${value};`);
    }
    if (out.length > 0) out.push("");

    const functions = ir.body.filter((t): t is FunctionDecl => t.tag === "FunctionDecl");
    functions.forEach((fn, i) => {
      emitFunction(fn, out, diags, base);
      if (i < functions.length - 1) out.push("");
    });

    const code = out.join("\n").replace(/[ \t]+$/gm, "").replace(/\n+$/, "");
    return { code: (code.trim() ? code : "// (nothing to translate)") + "\n", diagnostics: diags };
  },
};
