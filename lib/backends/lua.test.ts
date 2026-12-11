import { describe, it, expect } from "vitest";
import { compose } from "../core/pipeline";
import { cFrontend } from "../frontends/c";
import { luaBackend } from "./lua";

const convert = compose(cFrontend, luaBackend);
const out = (c: string) => convert(c).code.trim();
const diags = (c: string) => convert(c).diagnostics.map((d) => d.message);

/**
 * The on-demand helper prelude is asserted once, on its own, in "prelude".
 * Everywhere else it is noise in front of the lines under test.
 */
const PRELUDE = /^(?:(?:--[^\n]*\n)*local function c_\w+\([\s\S]*?\nend\n\n)+/;
const body = (c: string) => out(c).replace(PRELUDE, "");

describe("lua backend: structure", () => {
  it("function with a return", () => {
    expect(out(`int add(int a, int b) { return a + b; }`)).toBe(
      ["function add(a, b)", "  return a + b", "end"].join("\n"),
    );
  });

  it("main flattens to the chunk and loses its return", () => {
    expect(out(`int main() { int x = 5; return 0; }`)).toBe("local x = 5");
  });

  it("if / else if / else collapses into elseif", () => {
    const c = `int sign(int x) {
      if (x > 0) { return 1; } else if (x < 0) { return -1; } else { return 0; }
    }`;
    expect(out(c)).toBe(
      [
        "function sign(x)",
        "  if x > 0 then",
        "    return 1",
        "  elseif x < 0 then",
        "    return -1",
        "  else",
        "    return 0",
        "  end",
        "end",
      ].join("\n"),
    );
  });

  it("while", () => {
    expect(out(`int main() { int n = 5; while (n > 1) { n--; } }`)).toBe(
      ["local n = 5", "while n > 1 do", "  n = n - 1", "end"].join("\n"),
    );
  });

  it("do/while becomes repeat/until with the condition flipped, not dropped", () => {
    expect(out(`int main() { int n = 0; do { n++; } while (n < 3); }`)).toBe(
      ["local n = 0", "repeat", "  n = n + 1", "until n >= 3"].join("\n"),
    );
  });

  it("do/while with a non-comparison condition falls back to `until not`", () => {
    expect(out(`int main() { bool ok = true; do { ok = false; } while (ok && true); }`)).toBe(
      ["local ok = true", "repeat", "  ok = false", "until not (ok and true)"].join("\n"),
    );
  });

  it("globals are file-locals, functions are globals (so forward calls resolve)", () => {
    const c = `int total = 0;
int bump(int n) { total = total + n; return total; }
int main() { bump(2); printf("%d\\n", total); }`;
    expect(out(c)).toBe(
      [
        "local total = 0",
        "",
        "function bump(n)",
        "  total = total + n",
        "  return total",
        "end",
        "",
        "bump(2)",
        "print(total)",
      ].join("\n"),
    );
  });

  it("every emission ends in a single trailing newline", () => {
    expect(convert(`int main() { int x = 1; }`).code).toBe("local x = 1\n");
  });

  it("an empty module says so in Lua's comment syntax", () => {
    expect(convert("").code).toBe("-- (nothing to translate)\n");
    expect(out(`int main() { }`)).toBe("-- (nothing to translate)");
  });
});

/* ------------------------------------------------------------------------- */
/* The two off-by-one traps. These are the tests that matter most.           */
/* ------------------------------------------------------------------------- */

describe("lua backend: loop bounds are inclusive", () => {
  it("an EXCLUSIVE C bound loses one: i < 10 becomes `0, 9`", () => {
    expect(out(`int main() { int s = 0; for (int i = 0; i < 10; i++) { s += i; } }`)).toBe(
      ["local s = 0", "for i = 0, 9 do", "  s = s + i", "end"].join("\n"),
    );
  });

  it("an INCLUSIVE C bound maps straight across: i <= 10 becomes `0, 10`", () => {
    expect(out(`int main() { for (int i = 0; i <= 10; i++) { puts("x"); } }`)).toBe(
      ["for i = 0, 10 do", '  print("x")', "end"].join("\n"),
    );
  });

  it("a non-literal exclusive bound gets the subtraction, not a fold", () => {
    expect(out(`int main() { int n = 4; for (int i = 0; i < n; i++) { puts("x"); } }`)).toBe(
      ["local n = 4", "for i = 0, n - 1 do", '  print("x")', "end"].join("\n"),
    );
  });

  it("counting down: exclusive `i > 0` becomes `10, 1, -1`", () => {
    expect(out(`int main() { for (int i = 10; i > 0; i--) { puts("x"); } }`)).toBe(
      ["for i = 10, 1, -1 do", '  print("x")', "end"].join("\n"),
    );
  });

  it("counting down inclusive `i >= 0` keeps the bound", () => {
    expect(out(`int main() { for (int i = 10; i >= 0; i--) { puts("x"); } }`)).toBe(
      ["for i = 10, 0, -1 do", '  print("x")', "end"].join("\n"),
    );
  });

  it("a step other than 1 is the third bound, and the limit still drops by one", () => {
    // C visits 0,3,6,9 — and so does `for i = 0, 9, 3`.
    expect(out(`int main() { for (int i = 0; i < 10; i += 3) { puts("x"); } }`)).toBe(
      ["for i = 0, 9, 3 do", '  print("x")', "end"].join("\n"),
    );
  });

  it("warns that the numeric for variable is loop-local when C declared it outside", () => {
    const c = `int main() { int i; for (i = 0; i < 3; i++) { puts("x"); } printf("%d\\n", i); }`;
    expect(diags(c)).toContain(
      "Lua backend: the numeric 'for' variable 'i' is loop-local, so its value after the loop is unchanged.",
    );
  });
});

describe("lua backend: 1-based indexing (the subscript is shifted, never the loop)", () => {
  it("shifts the subscript and folds the arithmetic", () => {
    const c = `int main() { int a[5]; a[0] = 1; a[1] = a[0] + 2; int x = a[4]; }`;
    expect(body(c)).toBe(
      ["local a = c_array(5, 0)", "a[1] = 1", "a[2] = a[1] + 2", "local x = a[5]"].join("\n"),
    );
  });

  it("a variable subscript gets + 1; `i - 1` folds back to plain `i`", () => {
    const c = `int main() { int a[3]; int i = 1; a[i] = a[i - 1]; a[i + 1] = a[i]; }`;
    expect(body(c)).toBe(
      [
        "local a = c_array(3, 0)",
        "local i = 1",
        "a[i + 1] = a[i]",
        "a[i + 2] = a[i + 1]",
      ].join("\n"),
    );
  });

  it("STRATEGY: C's loop bounds survive untouched, so printed values match C", () => {
    // This is the whole argument for shifting the subscript instead of the
    // loop. `i` is both printed and used as an index; rewriting the loop to
    // run 1..3 would keep a[i] tidy and print 1,2,3 where C printed 0,1,2.
    const c = `int main() {
      int a[3];
      for (int i = 0; i < 3; i++) { a[i] = i * 10; }
      for (int i = 0; i < 3; i++) { printf("%d %d\\n", i, a[i]); }
    }`;
    expect(body(c)).toBe(
      [
        "local a = c_array(3, 0)",
        "for i = 0, 2 do",
        "  a[i + 1] = i * 10",
        "end",
        "for i = 0, 2 do",
        '  print(string.format("%d %d", i, a[i + 1]))',
        "end",
      ].join("\n"),
    );
    // Both programs print "0 0", "1 10", "2 20".
  });

  it("allocation is 1-based too, and the helper appears only when used", () => {
    expect(out(`int main() { int a[2]; }`)).toBe(
      [
        "-- C's `int a[n]` leaves n slots readable; a bare {} would make a",
        "-- read-before-write an arithmetic error on nil. Filled 1..n, because",
        "-- this backend keeps Lua's 1-based convention at the subscript.",
        "local function c_array(n, value)",
        "  local t = {}",
        "  for i = 1, n do t[i] = value end",
        "  return t",
        "end",
        "",
        "local a = c_array(2, 0)",
      ].join("\n"),
    );
    expect(out(`int main() { int x = 1; }`)).toBe("local x = 1");
  });

  it("a string subscript becomes a 1-based one-character substring", () => {
    const c = `char first(char *s) { return s[0]; }`;
    expect(out(c)).toBe(["function first(s)", "  return string.sub(s, 1, 1)", "end"].join("\n"));
  });

  it("reports what it cannot represent: an initializer list, and char-array length", () => {
    expect(diags(`int main() { int a[] = {1, 2, 3}; }`)).toContain(
      "Lua backend: the initializer list for 'a' did not survive parsing — check the table.",
    );
    expect(diags(`int main() { char s[10]; int n = strlen(s); }`)).toContain(
      "Lua backend: 's' is a char array, not a Lua string — '#' counts slots, not characters.",
    );
  });
});

/* ------------------------------------------------------------------------- */

describe("lua backend: operators", () => {
  it("integral `/` becomes `//`, float `/` stays `/`", () => {
    const c = `int main() { int a = 7; int b = 2; int c = a / b; double d = 7.0 / 2; }`;
    expect(out(c)).toBe(
      ["local a = 7", "local b = 2", "local c = a // b", "local d = 7.0 / 2"].join("\n"),
    );
  });

  it("a (float) cast keeps `/` float division, and (int) truncates toward zero", () => {
    const c = `int main() { int a = 7; float f = (float)a / 2; int t = (int)f; }`;
    expect(body(c)).toBe(["local a = 7", "local f = (a + 0.0) / 2", "local t = c_trunc(f)"].join("\n"));
  });

  it("C's xor is `~`, not `^` — `^` is exponentiation in Lua", () => {
    expect(out(`int main() { int a = 1; int b = a ^ 2; int c = ~a; }`)).toBe(
      ["local a = 1", "local b = a ~ 2", "local c = ~a"].join("\n"),
    );
  });

  it("re-derives parentheses from Lua's table, where & binds tighter than ==", () => {
    // C reads this as `a & (b == c)`; Lua would read the bare text as
    // `(a & b) == c`, so the parentheses have to come back.
    const c = `int main() { int a = 1; int b = 1; int c = 1; if (a & b == c) { puts("x"); } }`;
    expect(out(c)).toBe(
      [
        "local a = 1",
        "local b = 1",
        "local c = 1",
        "if a & (b == c) then",
        '  print("x")',
        "end",
      ].join("\n"),
    );
  });

  it("&& || ! != become and or not ~=", () => {
    const c = `int main() { bool p = true; if (p && !false || 1 != 2) { puts("x"); } }`;
    expect(out(c)).toBe(
      ["local p = true", "if p and not false or 1 ~= 2 then", '  print("x")', "end"].join("\n"),
    );
  });

  it("the ternary becomes `and`/`or`, and reports the false/nil hole", () => {
    expect(out(`int main() { int x = 5; int y = x > 3 ? 1 : 2; }`)).toBe(
      ["local x = 5", "local y = x > 3 and 1 or 2"].join("\n"),
    );
    // A boolean then-branch is exactly where the idiom breaks.
    expect(diags(`int main() { bool b = true; bool y = b ? false : true; }`)).toContain(
      "Lua backend: `cond and a or b` returns b when a is false/nil — rewrite as an if-statement.",
    );
  });

  it("compound assignment is expanded, including `^=` to xor", () => {
    const c = `int main() { int x = 1; x += 2; x *= 3; x ^= 1; x /= 2; }`;
    expect(out(c)).toBe(
      ["local x = 1", "x = x + 2", "x = x * 3", "x = x ~ 1", "x = x // 2"].join("\n"),
    );
  });

  it("unary plus is dropped — Lua has no such operator", () => {
    expect(out(`int main() { int x = +5; }`)).toBe("local x = 5");
  });

  it("`++` used for its value is reported, not guessed at", () => {
    expect(diags(`int main() { int i = 0; int j = i++; }`)).toContain(
      "Lua backend: '++' used as a value has no Lua form.",
    );
  });
});

describe("lua backend: continue has no keyword", () => {
  it("emits goto plus a label, and the label only when the body needs it", () => {
    const withIt = `int main() { for (int i = 0; i < 10; i++) { if (i == 3) { continue; } puts("x"); } }`;
    expect(out(withIt)).toBe(
      [
        "for i = 0, 9 do",
        "  if i == 3 then",
        "    goto continue",
        "  end",
        '  print("x")',
        "  ::continue::",
        "end",
      ].join("\n"),
    );
    expect(out(`int main() { for (int i = 0; i < 10; i++) { puts("x"); } }`)).not.toContain("::continue::");
  });

  it("works in a while loop too", () => {
    const c = `int main() { int i = 0; while (i < 3) { i++; if (i == 2) { continue; } puts("x"); } }`;
    expect(out(c)).toBe(
      [
        "local i = 0",
        "while i < 3 do",
        "  i = i + 1",
        "  if i == 2 then",
        "    goto continue",
        "  end",
        '  print("x")',
        "  ::continue::",
        "end",
      ].join("\n"),
    );
  });

  it("in a desugared C for-loop the label sits BEFORE the update, as C resumes", () => {
    // A doubling step is not a clean range, so this arrives as `ForC` and is
    // desugared to init + while + trailing update. The label has to precede
    // the update for `continue` to mean what C means by it — skip the rest of
    // the body, then still advance the loop — and it has to be last in its
    // own block to be legal, hence the inner do/end.
    const c = `int main() {
      for (int i = 1; i < 100; i = i * 2) { if (i == 8) { continue; } printf("%d\\n", i); }
    }`;
    expect(out(c)).toBe(
      [
        "local i = 1",
        "while i < 100 do",
        "  do",
        "    if i == 8 then",
        "      goto continue",
        "    end",
        "    print(i)",
        "    ::continue::",
        "  end",
        "  i = i * 2",
        "end",
      ].join("\n"),
    );
  });

  it("the inner block appears only where there is an update to protect", () => {
    // A plain `while` can put the label last in the loop body itself, which
    // is where Lua allows it without the extra nesting.
    const c = `int main() { int i = 0; while (i < 3) { i++; if (i == 2) { continue; } puts("x"); } }`;
    expect(out(c)).not.toContain("  do\n");
  });
});

describe("lua backend: intrinsics", () => {
  it("printf with no conversions", () => {
    expect(out(`int main() { printf("hello\\n"); }`)).toBe('print("hello")');
  });

  it("printf of a single bare %d skips string.format", () => {
    expect(out(`int main() { int n = 3; printf("%d\\n", n); }`)).toBe(
      ["local n = 3", "print(n)"].join("\n"),
    );
  });

  it("printf with text or a width keeps string.format", () => {
    expect(out(`int main() { int n = 3; printf("%d items\\n", n); }`)).toBe(
      ["local n = 3", 'print(string.format("%d items", n))'].join("\n"),
    );
    expect(out(`int main() { int n = 3; printf("%5d\\n", n); }`)).toBe(
      ["local n = 3", 'print(string.format("%5d", n))'].join("\n"),
    );
  });

  it("no trailing newline means io.write, because print would add one", () => {
    expect(out(`int main() { int n = 3; printf("n = %d", n); }`)).toBe(
      ["local n = 3", 'io.write(string.format("n = %d", n))'].join("\n"),
    );
  });

  it("C length modifiers are stripped — string.format rejects %lld", () => {
    expect(out(`int main() { int n = 3; printf("%lld\\n", n); }`)).toBe(
      ["local n = 3", "print(n)"].join("\n"),
    );
  });

  it("puts, strlen, sqrt, pow, abs", () => {
    const c = `int main() { puts("hi"); double r = sqrt(2.0); double p = pow(2.0, 3.0); int a = abs(-4); }`;
    expect(out(c)).toBe(
      [
        'print("hi")',
        "local r = math.sqrt(2.0)",
        "local p = (2.0 ^ 3.0)",
        "local a = math.abs(-4)",
      ].join("\n"),
    );
  });

  it("scanf reads with io.read, one call for several targets", () => {
    expect(out(`int main() { int n; scanf("%d", &n); }`)).toBe(
      ["local n = 0", 'n = io.read("n")'].join("\n"),
    );
    expect(out(`int main() { int a; int b; scanf("%d %d", &a, &b); }`)).toBe(
      ["local a = 0", "local b = 0", 'a, b = io.read("n", "n")'].join("\n"),
    );
  });

  it("malloc and free are reported rather than translated", () => {
    expect(diags(`int main() { int *p = malloc(4); free(p); }`)).toEqual([
      "Lua backend: 'malloc' dropped — use a table; Lua manages memory.",
      "Lua backend: 'free' dropped — Lua is garbage-collected.",
    ]);
  });
});
