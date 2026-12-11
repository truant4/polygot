/**
 * The IR — the neutral "waist" of the pipeline.
 *
 *   C source ─▶ [C frontend] ─▶  IR  ─▶ [Python backend] ─▶ Python
 *                                 ▲
 *          every frontend targets THIS, every backend consumes THIS.
 *
 * Rules that make the IR language-neutral (do not break these):
 *
 *  1. Calls stay neutral. `printf(...)` becomes `Call{ callee: "printf" }`,
 *     NOT a Python f-string. Each *backend* decides how a known call renders
 *     (f-string / println! / putStrLn). That mapping is the backend's job.
 *
 *  2. Loops keep their intent. A counting loop becomes `ForRange`, not a
 *     desugared `While` + counter. Imperative backends ignore the difference;
 *     functional backends (Haskell/OCaml) NEED the intent to emit a fold /
 *     recursion. `ForC` is the escape hatch for loops that aren't clean ranges.
 *
 *  3. Types may be Unknown. A dynamic frontend (Python/JS) emits `Unknown`.
 *     A static backend (Rust/Zig) runs inference or raises a diagnostic —
 *     it never crashes on Unknown.
 *
 * The node set below is deliberately small: it covers the current C→Python
 * subset. Grow it as you add constructs — add a variant here first, then teach
 * frontends to produce it and backends to consume it.
 */

/* ------------------------------------------------------------------ types -- */

export type IRType =
  | { tag: "Int" }
  | { tag: "Float" }
  | { tag: "Double" }
  | { tag: "Char" }
  | { tag: "Bool" }
  | { tag: "String" }
  | { tag: "Void" }
  | { tag: "Array"; element: IRType }
  | { tag: "Unknown" };

export const T = {
  Int: { tag: "Int" } as IRType,
  Float: { tag: "Float" } as IRType,
  Double: { tag: "Double" } as IRType,
  Char: { tag: "Char" } as IRType,
  Bool: { tag: "Bool" } as IRType,
  String: { tag: "String" } as IRType,
  Void: { tag: "Void" } as IRType,
  Unknown: { tag: "Unknown" } as IRType,
  Array: (element: IRType): IRType => ({ tag: "Array", element }),
};

/* ------------------------------------------------------------ expressions -- */

export type LiteralKind = "int" | "float" | "string" | "char" | "bool";

export type Expr =
  | { tag: "Literal"; kind: LiteralKind; value: string }
  | { tag: "Identifier"; name: string }
  | { tag: "Binary"; op: string; left: Expr; right: Expr }
  | { tag: "Unary"; op: string; operand: Expr; prefix: boolean }
  | { tag: "Call"; callee: string; args: Expr[] }
  | { tag: "Index"; array: Expr; index: Expr }
  /** Escape hatch: raw, already-neutral expression text. Avoid in new code. */
  | { tag: "RawExpr"; text: string };

/* ------------------------------------------------------------- statements -- */

export type Stmt =
  | { tag: "VarDecl"; name: string; type: IRType; init?: Expr }
  | { tag: "Assign"; target: Expr; op: string; value: Expr } // op: "=", "+=", ...
  | { tag: "ExprStmt"; expr: Expr }
  | { tag: "If"; cond: Expr; then: Stmt[]; otherwise?: Stmt[] }
  | { tag: "While"; cond: Expr; body: Stmt[] }
  | {
      tag: "ForRange";
      varName: string;
      start: Expr;
      end: Expr;
      step: Expr;
      inclusive: boolean;
      body: Stmt[];
    }
  /** A C-style for that isn't a clean numeric range. Backends may desugar it. */
  | {
      tag: "ForC";
      init?: Stmt;
      cond?: Expr;
      update?: Stmt;
      body: Stmt[];
    }
  | { tag: "Return"; value?: Expr }
  | { tag: "Break" }
  | { tag: "Continue" }
  /** Escape hatch: raw statement text, emitted as-is. Use only while migrating. */
  | { tag: "RawStmt"; text: string };

/* -------------------------------------------------------------- top level -- */

export interface Param {
  name: string;
  type: IRType;
}

export interface FunctionDecl {
  tag: "FunctionDecl";
  name: string;
  params: Param[];
  returnType: IRType;
  body: Stmt[];
  /** C's main(): backends flatten it to top level instead of emitting a def. */
  isEntry?: boolean;
}

export interface GlobalVar {
  tag: "GlobalVar";
  name: string;
  type: IRType;
  init?: Expr;
}

export type TopLevel = FunctionDecl | GlobalVar;

export interface Module {
  tag: "Module";
  body: TopLevel[];
}

export const emptyModule = (): Module => ({ tag: "Module", body: [] });
