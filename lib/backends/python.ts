/**
 * PYTHON BACKEND  —  IR Module  ─▶  Python source
 * =====================================================================
 * WORKED EXAMPLE: VarDecl, main()-flattening, and indentation are done. Walk
 * the IR tree and emit text; add a `case` per node following the VarDecl one.
 *
 * Two jobs that are specifically Python's:
 *  1. Indentation — pass an `indent` string down as you recurse into a block.
 *  2. The intrinsic table — how a neutral Call renders (printf → f-string, etc).
 *     That lives HERE, never in the frontend.
 */
import type { Backend, EmitResult } from "../core/pipeline";
import type { Expr, FunctionDecl, IRType, Module, Stmt } from "../core/ir";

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
    default:
      return "None";
  }
}

/* --------------------------------------------------------- emit expression -- */
/**
 * ✅ Done: Literal, Identifier, RawExpr.
 * 👉 YOU ADD: Binary (map `&&`→`and`, `||`→`or`), Unary (`!`→`not `),
 *    Call (the intrinsic table: printf → f-string, puts/scanf, else `name(args)`),
 *    Index (`a[i]`).
 */
function emitExpr(e: Expr): string {
  switch (e.tag) {
    case "Literal":
      if (e.kind === "bool") return e.value === "true" ? "True" : "False";
      return e.value; // int/float/string/char: C and Python agree here
    case "Identifier":
      return e.name;
    case "RawExpr":
      return e.text; // escape hatch — not modeled yet
    default:
      return `/* TODO expr: ${(e as { tag: string }).tag} */`;
  }
}

/* ---------------------------------------------------------- emit statement -- */
/**
 * Append the Python for one statement to `out`, prefixed with `indent`.
 * ✅ WORKED EXAMPLE: VarDecl. Return is handled too (and dropped inside main).
 * 👉 YOU ADD: Assign, If, While, ForRange, ExprStmt (for calls), Break/Continue.
 *    For a block-bearing node (If/While/ForRange) recurse with `indent + INDENT`.
 */
function emitStmt(
  s: Stmt,
  indent: string,
  out: string[],
  dropReturn: boolean,
): void {
  switch (s.tag) {
    case "VarDecl":
      out.push(
        indent + `${s.name} = ${s.init ? emitExpr(s.init) : defaultFor(s.type)}`,
      );
      break;

    case "Return":
      // main()'s return is dropped; a real function keeps it.
      if (!dropReturn) {
        out.push(indent + (s.value ? `return ${emitExpr(s.value)}` : "return"));
      }
      break;

    case "RawStmt":
      out.push(indent + `# TODO: ${s.text}`); // visibly flags what's unmodeled
      break;

    default:
      out.push(indent + `# TODO stmt: ${s.tag}`);
  }
}

/* ----------------------------------------------------------- emit function -- */

function emitFunction(fn: FunctionDecl, out: string[]): void {
  if (fn.isEntry) {
    // main(): flatten to top level, drop its return.
    for (const st of fn.body) emitStmt(st, "", out, true);
    return;
  }
  const params = fn.params.map((p) => p.name).join(", ");
  out.push(`def ${fn.name}(${params}):`);
  if (fn.body.length === 0) out.push(INDENT + "pass");
  for (const st of fn.body) emitStmt(st, INDENT, out, false);
}

/* ------------------------------------------------------------------ export -- */

export const pythonBackend: Backend = {
  id: "python",
  emit(ir: Module): EmitResult {
    const out: string[] = [];
    for (const top of ir.body) {
      if (top.tag === "FunctionDecl") emitFunction(top, out);
      else out.push(`${top.name} = ${top.init ? emitExpr(top.init) : "None"}`);
    }
    const code = out.join("\n");
    return { code: (code.trim() ? code : "# (nothing to translate)") + "\n", diagnostics: [] };
  },
};
