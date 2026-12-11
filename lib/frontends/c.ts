/*
 * C FRONTEND  —  C source  ─▶  IR Module
 * =====================================================================
 * WORKED EXAMPLE: the VarDecl path is fully implemented end to end; use it as
 * the template for the other statements/expressions. Anything not yet handled
 * falls back to a Raw* node (an escape hatch) so output is never fully broken.
 *
 * SCOPE FOR NOW: one function with a FLAT body (no nested if/for/while blocks).
 * That's enough to learn the node pattern. The NEXT milestone is brace-aware
 * tokenizing so nested blocks become structure — the legacy `tokenize` in
 * ../legacy/c-to-python.js shows exactly how (each `{` opens a child block).
 */
import type { Frontend, ParseResult } from "../core/pipeline";
import type { Expr, IRType, Param, Stmt } from "../core/ir";
import { emptyModule, T } from "../core/ir";
import { warning, type Diagnostic } from "../core/diagnostics";

/* ----------------------------------------------------------- pre-cleaning -- */

const stripComments = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
const stripPreprocessor = (s: string) => s.replace(/^\s*#.*$/gm, "");

/** Map a C type keyword to an IR type. Python ignores it; static targets won't. */
function cType(keyword: string): IRType {
  switch (keyword) {
    case "int":
    case "long":
    case "short":
      return T.Int;
    case "float":
      return T.Float;
    case "double":
      return T.Double;
    case "char":
      return T.Char;
    case "bool":
      return T.Bool;
    case "void":
      return T.Void;
    default:
      return T.Unknown;
  }
}

/* -------------------------------------------------------- expression parse -- */
/**
 * Turn one expression's text into an IR Expr.
 * Done: literals + identifiers. Everything else → RawExpr (escape hatch).
 * 👉 YOU ADD: Binary (`a + b`), Unary (`!x`), Call (`foo(1,2)`), Index (`a[i]`).
 */

function parseExpr(text: string): Expr {
  const s = text.trim();
  if (/^".*"$/.test(s)) return { tag: "Literal", kind: "string", value: s };
  if (/^'.*'$/.test(s)) return { tag: "Literal", kind: "char", value: s };
  if (/^(true|false)$/.test(s))
    return { tag: "Literal", kind: "bool", value: s };
  if (/^-?\d+$/.test(s)) return { tag: "Literal", kind: "int", value: s };
  if (/^-?\d*\.\d+$/.test(s))
    return { tag: "Literal", kind: "float", value: s };
  if (/^[A-Za-z_]\w*$/.test(s)) return { tag: "Identifier", name: s };
  return { tag: "RawExpr", text: s };
}

/* --------------------------------------------------------- statement parse -- */

// VarDecl pattern:  `int x = 5`  or  `int x`  (no trailing ';')
const DECL =
  /^(int|long|short|float|double|char|bool|void)\s+([A-Za-z_]\w*)\s*(?:=\s*(.+))?$/;

const ASSIGN = /^([A-Za-z_]\w*)\s*(=|\+=|-=|\*=|\/=|%=)\s*(.+)$/;

/**
 * Turn one statement's text (no trailing ';') into an IR Stmt.
 * ✅ WORKED EXAMPLE below: VarDecl.
 * 👉 YOU ADD more branches following the same shape, e.g.:
 *      Assign  — `x = expr`        → { tag:"Assign", target, op:"=", value }
 *      Return  — `return expr`     → { tag:"Return", value }
 *      Call    — `printf(...)`     → { tag:"ExprStmt", expr:{tag:"Call",...} }
 *    Put more specific patterns first (a VarDecl like `int x = 5` must match
 *    before a bare Assign `x = 5`).
 */
function parseStatement(text: string, diags: Diagnostic[]): Stmt {
  const s = text.trim();

  // ---- VarDecl -----------------------------------------------------------
  const decl = s.match(DECL);
  const asg = s.match(ASSIGN);
  if (asg) {
    const [target, op, valueText] = asg;
    return {
      tag: "Assign",
      target: parseExpr(target),
      op,
      value: parseExpr(valueText),
    };
  }
  if (decl) {
    const [, typeKw, name, initText] = decl;
    return {
      tag: "VarDecl",
      name,
      type: cType(typeKw),
      init: initText ? parseExpr(initText) : undefined,
    };
  }

  // ---- (your future branches go here) ------------------------------------

  // Not modeled yet → keep the text so nothing is silently lost.
  diags.push(warning(`C frontend: unhandled statement "${s}"`));
  return { tag: "RawStmt", text: s };
}

/* ---------------------------------------------------------- function parse -- */

// One function:  <ret> <name>(<params>) { <body> }
const FUNC = /^([A-Za-z_]\w*)\s+([A-Za-z_]\w*)\s*\(([^)]*)\)\s*\{([\s\S]*)\}$/;

function parseParams(text: string): Param[] {
  return text
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p && p !== "void")
    .map((p) => {
      const parts = p.split(/\s+/);
      return { name: parts[parts.length - 1], type: cType(parts[0]) };
    });
}

function parseStatements(body: string, diags: Diagnostic[]): Stmt[] {
  // FLAT split on ';'. (Nested blocks are the next milestone — see header.)
  return body
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => parseStatement(s, diags));
}

/* ------------------------------------------------------------------ export -- */

export const cFrontend: Frontend = {
  id: "c",
  parse(src: string): ParseResult {
    const diags: Diagnostic[] = [];
    const clean = stripPreprocessor(stripComments(src)).trim();
    const module = emptyModule();

    const fn = clean.match(FUNC);
    if (!fn) {
      diags.push(
        warning(
          "C frontend: expected a single function (nested blocks aren't parsed yet).",
        ),
      );
      return { ir: module, diagnostics: diags };
    }

    const [, retKw, name, paramsText, body] = fn;
    module.body.push({
      tag: "FunctionDecl",
      name,
      params: parseParams(paramsText),
      returnType: cType(retKw),
      isEntry: name === "main", // main() gets flattened by the backend
      body: parseStatements(body, diags),
    });

    return { ir: module, diagnostics: diags };
  },
};
