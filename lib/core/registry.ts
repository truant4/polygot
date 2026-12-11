/**
 * The converter registry: which (from → to) pairs can actually run.
 *
 * A pair maps to a `Converter`, built with `compose(frontend, backend)`.
 *
 * C→Python now runs through the real pipeline. The legacy transpiler is kept
 * (and still has its own spec) as the reference the pipeline was checked
 * against — lib/pipeline.test.ts reproduces every case from
 * lib/legacy/c-to-python.test.js — but it is no longer what the app runs.
 *
 *   N frontends + M backends  ⇒  up to N×M pairs, but you only WRITE N+M pieces.
 */
import type { Converter } from "./pipeline";
import { compose } from "./pipeline";
import type { Backend } from "./pipeline";
import { cFrontend } from "../frontends/c";
import { pythonBackend } from "../backends/python";
import { javascriptBackend } from "../backends/javascript";
import { typescriptBackend } from "../backends/typescript";
import { phpBackend } from "../backends/php";
import { rubyBackend } from "../backends/ruby";
import { luaBackend } from "../backends/lua";
import { rustBackend } from "../backends/rust";
import { zigBackend } from "../backends/zig";
import { odinBackend } from "../backends/odin";
import { csharpBackend } from "../backends/csharp";
import { adaBackend } from "../backends/ada";
import { ocamlBackend } from "../backends/ocaml";
import { haskellBackend } from "../backends/haskell";
import { clojureBackend } from "../backends/clojure";
import { LANGUAGES, type LanguageSpec } from "./languages";

export const pairKey = (from: string, to: string): string => `${from}->${to}`;

/**
 * Every backend the pipeline can emit to. Adding a language is an import plus
 * an entry here — the pairs are derived, not hand-listed, so a new backend
 * becomes reachable from every frontend at once. That is the N+M payoff: the
 * table below never grows quadratically.
 */
const BACKENDS: Backend[] = [
  pythonBackend,
  javascriptBackend,
  typescriptBackend,
  phpBackend,
  rubyBackend,
  luaBackend,
  rustBackend,
  zigBackend,
  odinBackend,
  csharpBackend,
  adaBackend,
  ocamlBackend,
  haskellBackend,
  clojureBackend,
];

/** C is the only frontend so far; this cross-product grows when others land. */
const FRONTENDS = [cFrontend];

const CONVERTERS: Record<string, Converter> = Object.fromEntries(
  FRONTENDS.flatMap((f) =>
    BACKENDS.filter((b) => b.id !== f.id).map((b) => [pairKey(f.id, b.id), compose(f, b)]),
  ),
);

export function getConverter(from: string, to: string): Converter | undefined {
  return CONVERTERS[pairKey(from, to)];
}

export function isSupported(from: string, to: string): boolean {
  return pairKey(from, to) in CONVERTERS;
}

/** Every from→to pair that has a working converter. Drives the UI + API. */
export function supportedPairs(): Array<{ from: string; to: string }> {
  return Object.keys(CONVERTERS).map((k) => {
    const [from, to] = k.split("->");
    return { from, to };
  });
}

/** The full language catalog (for populating pickers). */
export function listLanguages(): LanguageSpec[] {
  return Object.values(LANGUAGES);
}
