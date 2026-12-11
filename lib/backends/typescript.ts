/**
 * TYPESCRIPT BACKEND  —  IR Module  ─▶  TypeScript source
 * =====================================================================
 * TypeScript's *runtime* is JavaScript's, so everything that can go wrong at
 * runtime — float `/` where C truncated, console.log's implicit newline, the
 * missing scanf — goes wrong identically in both, and is solved once in
 * javascript.ts. This file is deliberately thin: it drives that same emitter
 * through its `TypeStyle` seam and supplies the one thing TypeScript has and
 * JavaScript does not.
 *
 * That is not a cosmetic difference. The C frontend is the only stage that
 * ever knew `double x` from `int x`, and the IR is the only place that record
 * survives. A JavaScript backend has nowhere to put it; here it lands in the
 * output as `let x: number`, `function f(a: number): number`, and
 * `new Array<number>(n)`.
 *
 * What TypeScript cannot say, and why:
 *
 *  - `T.Unknown` reaches us from a pointer cast or a C type keyword the
 *    frontend did not recognise. It is *not* rendered as `unknown` on a
 *    variable: `let x: unknown = 0` then rejects `x + 1`, so an annotation
 *    there would turn a translation gap into a compile error at the use site.
 *    Variables and return types with an unknown type are left unannotated and
 *    inferred, which is both legal and usually right. Parameters cannot be
 *    left bare — under `strict` an implicit `any` is an error — so those do
 *    get `: unknown`, plus a warning, because a reader has to resolve them by
 *    hand before the file compiles.
 *
 *  - `Char` becomes `string`. C's `char` is a small integer, but the frontend
 *    collapses `char *s` to `T.Char` as well, and a string parameter is the
 *    overwhelmingly more common case. The cost is noted in the report.
 *
 * Formatting, precedence, intrinsics and integer division are NOT duplicated
 * here on purpose — a second copy is a second thing to get out of step.
 */
import type { Backend, EmitResult } from "../core/pipeline";
import type { IRType, Module } from "../core/ir";
import { emitEcmaScript, type Note, type TypeStyle } from "./javascript";

/**
 * An IR type as TypeScript spells it, or `null` when TypeScript has no
 * honest name for it. `null` is distinct from `"unknown"`: the caller decides
 * whether this site can be left to inference or must be annotated anyway.
 */
function tsType(type: IRType): string | null {
  switch (type.tag) {
    case "Int":
    case "Float":
    case "Double":
      // One numeric type. The int/float distinction is kept only by the
      // `Math.trunc` the shared emitter wraps around integral division.
      return "number";
    case "Char":
    case "String":
      return "string";
    case "Bool":
      return "boolean";
    case "Void":
      return "void";
    case "Array": {
      const el = tsType(type.element);
      // An array of something unnameable is still usefully an array.
      return `${el ?? "unknown"}[]`;
    }
    case "Unknown":
      return null;
  }
}

const UNKNOWN_VAR =
  "TypeScript backend: a declaration's C type was not recoverable — left unannotated for inference.";
const UNKNOWN_PARAM =
  "TypeScript backend: a parameter's C type was not recoverable — annotated `unknown`, which will not compile until it is narrowed.";
const UNKNOWN_RETURN =
  "TypeScript backend: a return type was not recoverable — left unannotated for inference.";

const typescriptStyle: TypeStyle = {
  varAnnotation(type: IRType, hasInit: boolean, note: Note): string {
    const t = tsType(type);
    if (t !== null) return `: ${t}`;
    // With an initializer, inference does strictly better than `unknown`.
    if (!hasInit) note(UNKNOWN_VAR);
    return "";
  },

  paramAnnotation(type: IRType, note: Note): string {
    const t = tsType(type);
    if (t !== null) return `: ${t}`;
    // `strict` makes a bare parameter an implicit-any error, so something has
    // to be written. `unknown` is the form that refuses to be ignored.
    note(UNKNOWN_PARAM);
    return ": unknown";
  },

  returnAnnotation(type: IRType, note: Note): string {
    const t = tsType(type);
    if (t !== null) return `: ${t}`;
    note(UNKNOWN_RETURN);
    return "";
  },

  arrayAllocType(element: IRType): string {
    const t = tsType(element);
    // `new Array(n)` infers `any[]`; the type argument is what makes
    // `new Array<number>(n).fill(0)` a `number[]`.
    return t ? `<${t}>` : "";
  },
};

export const typescriptBackend: Backend = {
  id: "typescript",
  emit: (ir: Module): EmitResult => emitEcmaScript(ir, typescriptStyle),
};
