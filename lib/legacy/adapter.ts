/**
 * Adapter around the ORIGINAL hand-written C→Python transpiler
 * (./c-to-python.js, lifted straight from the old Vite app).
 *
 * It does C→Python in a single pass, with no IR. We wrap it as a `Converter`
 * so the app keeps working *today* while the real `frontends/c` + `backends/python`
 * pipeline is filled in.
 *
 * MIGRATION TARGET: once `cFrontend` and `pythonBackend` produce correct output,
 * swap this entry in the registry for `compose(cFrontend, pythonBackend)` and
 * delete this adapter. The legacy source stays as your reference for the logic.
 */
import type { Converter } from "../core/pipeline";
// Legacy .js module; types are inferred because tsconfig has allowJs: true.
import { transpile } from "./c-to-python.js";

export const legacyCToPython: Converter = (src: string) => ({
  code: transpile(src) as string,
  diagnostics: [],
});
