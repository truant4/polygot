/**
 * The converter registry: which (from → to) pairs can actually run.
 *
 * A pair maps to a `Converter`. The intended way to build one is
 * `compose(frontend, backend)`. For now C→Python is backed by the legacy
 * adapter so the app works end to end; the composed version is shown commented
 * out as the target you migrate toward.
 *
 *   N frontends + M backends  ⇒  up to N×M pairs, but you only WRITE N+M pieces.
 */
import type { Converter } from "./pipeline";
// import { compose } from "./pipeline";
import { legacyCToPython } from "../legacy/adapter";
import { LANGUAGES, type LanguageSpec } from "./languages";

// When the real pipeline is ready, switch to composed converters:
//   import { cFrontend } from "../frontends/c";
//   import { pythonBackend } from "../backends/python";
//   "c->python": compose(cFrontend, pythonBackend),

const CONVERTERS: Record<string, Converter> = {
  "c->python": legacyCToPython,
};

export const pairKey = (from: string, to: string): string => `${from}->${to}`;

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
