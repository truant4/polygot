# Polyglot

Source-to-source code converter. Next.js (App Router) + Tailwind v4 + TypeScript.

## The architecture (why it's shaped this way)

```
source text ─▶ [frontend] ─▶ IR Module ─▶ [backend] ─▶ target text
               one per SOURCE              one per TARGET
```

The **IR** in the middle is language-neutral. That's what turns "N sources ×
M targets" into "N + M pieces to write": each new language is one frontend
and/or one backend, never a new pair-specific transpiler.

## Where things live

| Path | What it is |
|------|------------|
| `lib/core/ir.ts` | The IR node types — the contract every stage obeys. |
| `lib/core/pipeline.ts` | `Frontend` / `Backend` / `Converter` types + `compose()`. |
| `lib/core/languages.ts` | The language catalog + `LanguageSpec` (one source of truth). |
| `lib/core/registry.ts` | Which `from → to` pairs have a working converter. |
| `lib/frontends/c.ts` | **STUB** — C source → IR. Your work goes here. |
| `lib/backends/python.ts` | **STUB** — IR → Python. Your work goes here. |
| `lib/legacy/c-to-python.js` | The original single-pass transpiler (reference + currently live). |
| `lib/highlight.ts` | The simple output highlighter (keywords/strings/numbers/comments/calls). |
| `components/` | `Toolbar`, `CodePane`, `LanguagePicker`, `Highlighted`. |
| `app/api/convert` · `app/api/languages` | Thin HTTP wrappers over the same lib. |

## Current state

- The app **works today**: C → Python runs through `lib/legacy/` (the old
  transpiler, wrapped as a `Converter`).
- The real pipeline (`frontends/c` + `backends/python`) is **stubbed**. The
  stubs contain a function-by-function map from the legacy code to the IR.

## Your next steps

1. Fill in `lib/frontends/c.ts` (C → IR) and `lib/backends/python.ts` (IR →
   Python), porting logic from `lib/legacy/c-to-python.js`.
2. In `lib/core/registry.ts`, swap `"c->python"` from the legacy adapter to
   `compose(cFrontend, pythonBackend)`. Keep `lib/legacy/c-to-python.test.js`
   green against it — those tests are the behavior contract.
3. Add a language: new entry in `languages.ts`, a frontend and/or backend, and
   register the pair. It appears in the picker and the API automatically.

## Run

```bash
npm install
npm run dev        # http://localhost:3000
npm test           # legacy transpiler tests (vitest)
npm run typecheck  # tsc --noEmit
```
