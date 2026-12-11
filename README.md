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
| `lib/frontends/c.ts` | C source → IR. Lexer, precedence-climbing expression parser, block builder. The only frontend. |
| `lib/backends/*.ts` | IR → one target language, 14 of them. `python.ts` is the worked example to copy. |
| `lib/backends/*.test.ts` | Per-backend suites asserting exact emitted strings. |
| `lib/legacy/c-to-python.js` | The original single-pass transpiler. Reference only — **not** what the app runs. |
| `scripts/equivalence.py` | Compiles C with `gcc`, converts, runs both, diffs the output. Add a language to `TARGETS`. |
| `lib/highlight.ts` | The simple output highlighter (keywords/strings/numbers/comments/calls). |
| `components/` | `Toolbar`, `CodePane`, `LanguagePicker`, `Highlighted`. |
| `app/api/convert` · `app/api/languages` | Thin HTTP wrappers over the same lib. |
| `lib/auth/providers.ts` | The OAuth provider catalog (GitHub, Google) — one source of truth. |
| `lib/auth/session.ts` | Signed-cookie sessions + the OAuth crypto bits. |
| `lib/auth/urls.ts` | `redirect_uri` construction and open-redirect guarding. |
| `app/api/auth/*` | Sign-in: provider redirect, callback, current session. |
| `app/login/page.tsx` | The sign-in page. Server-rendered, ships no JS. |
| `app/(app)/layout.tsx` | The site chrome (header). A route group, so `/` stays `/`. |
| `components/SiteHeader.tsx` | Top bar: product name + sign in / sign out. |
| `components/ProviderButton.tsx` | One "Continue with X" link + brand mark. |
| `components/Initials.tsx` | The round initials badge for a signed-in user. |

## Auth

Three endpoints, hand-rolled on the Authorization Code flow — no new
dependencies, no database.

| Endpoint | What it does |
|----------|--------------|
| `GET /api/auth/:provider` | 302 to the provider's consent screen. `?returnTo=/path` sets where to land after. |
| `GET /api/auth/:provider/callback` | Verifies `state`, trades `code` for a token, reads the profile, sets the session cookie. |
| `GET /api/auth/session` | `{ user }` or `{ user: null }` — always 200. |
| `POST /api/auth/logout` | Clears the session cookie. Form-post or JSON. |
| `GET /login` | The page. Provider buttons, error banner, signed-in state. |

`:provider` is `github` or `google`. Both run through the *same* two route
files: everything that differs between providers (URLs, scopes, how to read
their user JSON) is data in `lib/auth/providers.ts`, exactly like the language
catalog. A third provider is one entry there plus two env vars — no new routes.

**How a session works.** There is no session table. The session *is* the
cookie: a JSON payload plus an HMAC-SHA256 signature, both base64url, signed
with `AUTH_SECRET`. The server verifies a cookie it issued without storing
anything. The cost is that a session can't be revoked server-side before it
expires (7 days) — swap the payload for a session id and a store when that
matters.

**What guards the flow.** A short-lived (10 min) HttpOnly cookie, sealed the
same way, carries the CSRF `state` and the PKCE verifier across the redirect,
so the callback can tell that the response belongs to a flow this browser
started. PKCE is used for Google; GitHub's OAuth Apps don't support it, so
`state` alone carries the defense there. `?returnTo=` accepts local paths only
— an absolute URL there would be an open redirect. The provider access token
is used once, in the callback, and never stored.

**Setup.** Copy `.env.example` to `.env.local` and fill it in — it lists the
callback URLs to register with each provider. `AUTH_SECRET` is required
(`openssl rand -hex 32`); the app throws rather than fall back to a default,
since a predictable secret makes every session forgeable.

**The page.** `/login` is a server component: it reads the session cookie
during the render, so a signed-in visitor never sees a "signed out" flash. It
ships no JavaScript — the provider controls are plain `<a>` links, because
OAuth needs a real top-level navigation to the provider's own origin. The
buttons are generated from the provider catalog, so a new provider appears
there on its own; one with no credentials in the env renders disabled, naming
the vars to set, instead of as a live button that 500s on click.

Both browser-facing routes send failures back to `/login?error=<code>` rather
than showing a visitor raw JSON. The code is one of `denied`, `state`,
`provider`, `config`, and the page phrases it; the provider's own error text is
logged server-side and never put in the URL, since reflecting attacker-
influencable text onto the page is an injection vector. `GET /api/auth/session`
still answers in JSON — it's the one of the three meant for callers, not browsers.

**The header.** `components/SiteHeader.tsx` shows "Sign in" or the signed-in
user with a Sign out button. It's a server component reading the cookie during
the render, so the first paint is already correct — no "Sign in" flashing to a
name a moment later. It lives in a `(app)` route group layout rather than the
root layout: the parentheses add no URL segment, so the converter is still `/`,
but `/login` sits outside the group and stays a clean centered card with no
header offering to sign you in while you're signing in.

One consequence worth knowing: `/` is now server-rendered rather than
prerendered as static, because the header reads cookies. The converter itself
still runs entirely client-side, so the page the server renders is just the
shell. To get static back you'd either make the header client-side and accept
the flash, or reach for Partial Prerendering.

**Signing out** is `POST`, not `GET` — a GET logout fires from any `<img src>`
or link prefetch, which signs people out at random. The header posts a plain
HTML form, so it works with no JavaScript; the route answers JSON for
programmatic callers instead, chosen by `Accept`. It refuses cross-site posts
(`Sec-Fetch-Site` / `Origin`), and it signs you out of Polyglot only — the
provider's own session is untouched.

## Current state

**C converts to 14 languages**, all through the one pipeline
(`compose(cFrontend, <lang>Backend)`). The registry derives the pairs from a
backend list, so adding a backend is an import and one entry — the table never
grows quadratically.

    python  javascript  typescript  php   ruby    lua    rust
    zig     odin        csharp      ada   ocaml   haskell clojure

`lib/legacy/` is kept as the reference the pipeline was checked against —
`lib/pipeline.test.ts` reproduces every case in `lib/legacy/c-to-python.test.js`
— but it is not what the app runs.

### How far each language is actually verified

This distinction matters more than the test count. Only some of these have a
toolchain on a typical dev box, so only some have been *executed*:

| Verified by | Languages | What was checked |
|---|---|---|
| **Running it** | python, javascript, typescript, php, rust | 6 C programs compiled with `gcc`, converted, run, output diffed — **30/30 byte-identical** |
| **Unit tests + review only** | ruby, lua, zig, odin, csharp, ada, ocaml, haskell, clojure | Output asserted as exact strings and checked against each language's rules. **Never executed** — "it compiles" is a judgement, not a measurement |

If you install a toolchain, extend `TARGETS` in the equivalence harness and
move a language up a row. That is the single highest-value thing you can do
here, because the second row's gaps are the ones nobody has proven.

### What the pipeline handles

Functions and calls, `if`/`else if`/`else`, `while`, `do`/`while`, counting
`for` loops (as `ForRange`) and general ones (as `ForC`), `break`/`continue`,
1-D arrays, casts, the ternary, and `printf`/`scanf`/`puts`. Expressions go
through a real precedence parser rather than regex substitution.

Each backend re-derives parentheses from **its own** precedence table, which is
not optional: `a & b == c` regroups differently in Python, Lua, Rust, Odin,
OCaml and Haskell, and emitting C's grouping would silently change the answer.

Things that are easy to get silently wrong, and where they are handled:

| Hazard | Languages affected | Fix |
|---|---|---|
| `/` returns a float, C truncates | python, javascript, typescript, php, lua | `//`, `Math.trunc`, `intdiv` — only when both operands are integral |
| `/` and `%` floor, C truncates | lua, ruby, haskell, clojure | `quot`/`rem`; diverges only on negatives (warned) |
| Arrays index from 1 | lua | the *subscript* is shifted, never the loop, so `printf("%d", i)` still prints what C printed |
| `for` bound is inclusive | lua | `stop - 1` for an exclusive C bound |
| `0` is truthy | clojure | every numeric condition becomes `(not (zero? x))` |
| `!` is bitwise on integers | rust | `!n` becomes `n == 0` |
| Signed `/` is not an operator | zig | `@divTrunc` |
| Declarations must precede statements | ada | a hoisting pass; loop variables deliberately not hoisted |
| No mutable top-level binding | haskell | **unfixed** — see below |

### Known gaps

**Frontend** (these affect every backend, so they are the highest leverage):

- **Braced initializers.** `int a[3] = {1,2,3}` keeps only the first element.
  It warns rather than lying, but the fix is a real `ArrayLit` IR node, which
  then needs handling in all 14 backends.
- **Array parameters lose their arrayness**: `void f(int a[])` arrives as a
  scalar, because `parseParams` strips the `[]`.
- **`char *` is not a string.** Pointers are stripped, so `char *s` arrives as
  `Char` and no string-typed variable is reachable except from a literal.
- `switch`, structs, `typedef`, pointers, multi-dimensional arrays.

**Backend**, worst first — each of these produces a program that runs and gives
a *wrong answer*, so they are flagged with diagnostics at conversion time:

1. **haskell**: a written-to global is dropped (no mutable top-level binding),
   so reads see the initializer. A loop that both accumulates and returns early
   loses the early return.
2. **rust**: a mutated global is emitted as an immutable `static`, because
   `static mut` would need `unsafe` at every use.
3. **clojure**: a condition whose type the IR cannot pin down is emitted bare,
   and if it is a C int the test is inverted.
4. **zig**: `std.debug.print` writes to **stderr** where C wrote to stdout —
   right digits, wrong stream. Unused locals are also compile errors in Zig, so
   a faithful translation of a C function with a dead variable will not build.
5. **ada**: no bitwise operators on signed integers, so `& | ^ ~` on an
   `Integer` will not compile without a modular type.

## Your next steps

1. **Install a toolchain and move a language into the executed row.** The
   harness takes a new entry in `TARGETS` (extension, build command, run
   command) and nothing else.
2. **Add the `ArrayLit` IR node** and teach the backends to emit a real
   collection literal. Every backend has an exhaustive switch with a
   `never`-typed default, so the compiler will list every site to fix.
3. **Add a frontend.** This is the big one: 14 backends exist and *one*
   frontend feeds them, so a Python or JavaScript frontend would immediately
   give 14 more pairs for one file's work. Follow `lib/frontends/c.ts` —
   lexer, precedence-climbing parser, block builder.
4. **Close a backend gap** from the numbered list above, worst first.
5. Grow the IR when a construct doesn't fit: add the variant in `ir.ts` first,
   then teach frontends to produce it and backends to consume it — that order
   keeps the waist language-neutral.

## Run

```bash
npm install
npm run dev        # http://localhost:3000
npm test           # legacy transpiler tests (vitest)
npm run typecheck  # tsc --noEmit
```
