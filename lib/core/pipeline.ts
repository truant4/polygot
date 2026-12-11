/**
 * The pipeline contract. Everything flows through three shapes:
 *
 *   Frontend:  source text  ─▶  IR Module      (understands ONE source language)
 *   Backend:   IR Module    ─▶  target text    (produces ONE target language)
 *   Converter: source text  ─▶  target text    (a from→to pair, UI/API call this)
 *
 * A converter is normally `compose(frontend, backend)`. During migration a pair
 * may be backed by a direct legacy function instead — same `Converter` shape, so
 * callers never know the difference.
 */
import type { Module } from "./ir";
import type { Diagnostic } from "./diagnostics";

export interface ParseResult {
  ir: Module;
  diagnostics: Diagnostic[];
}

export interface EmitResult {
  code: string;
  diagnostics: Diagnostic[];
}

export interface ConvertResult {
  code: string;
  diagnostics: Diagnostic[];
}

export interface Frontend {
  /** Language id, e.g. "c". Matches an entry in the language catalog. */
  id: string;
  parse(src: string): ParseResult;
}

export interface Backend {
  /** Language id, e.g. "python". */
  id: string;
  emit(ir: Module): EmitResult;
}

export type Converter = (src: string) => ConvertResult;

/** Build a converter from a frontend and a backend. This is the whole point. */
export function compose(frontend: Frontend, backend: Backend): Converter {
  return (src: string): ConvertResult => {
    const parsed = frontend.parse(src);
    const emitted = backend.emit(parsed.ir);
    return {
      code: emitted.code,
      diagnostics: [...parsed.diagnostics, ...emitted.diagnostics],
    };
  };
}
