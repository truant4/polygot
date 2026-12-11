import { describe, it, expect } from "vitest";
import { compose } from "../core/pipeline";
import { cFrontend } from "../frontends/c";
import { rubyBackend } from "./ruby";

const convert = compose(cFrontend, rubyBackend);
const out = (c: string) => convert(c).code.trim();
const diags = (c: string) => convert(c).diagnostics.map((d) => d.message);

describe("ruby backend: structure", () => {
  it("function with a return", () => {
    expect(out(`int add(int a, int b) { return a + b; }`)).toBe(
      ["def add(a, b)", "  return a + b", "end"].join("\n"),
    );
  });

  it("a parameterless function gets no empty parens", () => {
    expect(out(`int five() { return 5; }`)).toBe(["def five", "  return 5", "end"].join("\n"));
  });

  it("main flattens to the top level and loses its return", () => {
    expect(out(`int main() { int x = 5; return 0; }`)).toBe("x = 5");
  });

  it("if / else if / else collapses into elsif", () => {
    const c = `int sign(int x) {
      if (x > 0) { return 1; } else if (x < 0) { return -1; } else { return 0; }
    }`;
    expect(out(c)).toBe(
      [
        "def sign(x)",
        "  if x > 0",
        "    return 1",
        "  elsif x < 0",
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
      ["n = 5", "while n > 1", "  n -= 1", "end"].join("\n"),
    );
  });

  it("do/while keeps its condition as a trailing guard", () => {
    expect(out(`int main() { int n = 0; do { n++; } while (n < 3); }`)).toBe(
      ["n = 0", "loop do", "  n += 1", "  break unless n < 3", "end"].join("\n"),
    );
  });

  it("every emission ends in a single trailing newline", () => {
    expect(convert(`int main() { int x = 1; }`).code).toBe("x = 1\n");
  });

  it("an empty module says so in Ruby's comment syntax", () => {
    expect(convert("").code).toBe("# (nothing to translate)\n");
    expect(out(`int main() { }`)).toBe("# (nothing to translate)");
  });

  it("defaults for a declaration with no initializer", () => {
    expect(out(`int main() { int n; double d; bool ok; char c; }`)).toBe(
      ["n = 0", "d = 0.0", "ok = false", 'c = ""'].join("\n"),
    );
  });
});

/* ------------------------------------------------------------------------- */

describe("ruby backend: globals cross into a def only with $", () => {
  it("decorates a C global and its uses", () => {
    const c = `int total = 0;
int bump(int n) { total = total + n; return total; }
int main() { bump(2); printf("%d\\n", total); }`;
    expect(out(c)).toBe(
      [
        "$total = 0",
        "",
        "def bump(n)",
        "  $total = $total + n",
        "  return $total",
        "end",
        "",
        "bump(2)",
        "puts $total",
      ].join("\n"),
    );
  });

  it("a parameter of the same name wins, exactly as in C", () => {
    const c = `int n = 1;
int twice(int n) { return n * 2; }`;
    expect(out(c)).toBe(["$n = 1", "", "def twice(n)", "  return n * 2", "end"].join("\n"));
  });

  it("warns when main runs before the methods below it exist", () => {
    const c = `int main() { helper(); }
int helper() { return 1; }`;
    expect(diags(c)).toContain(
      "Ruby backend: main is flattened in place and runs before methods defined after it exist.",
    );
  });
});

describe("ruby backend: ForRange.inclusive is Ruby's .. versus ...", () => {
  it("an EXCLUSIVE bound becomes a three-dot range", () => {
    expect(out(`int main() { int s = 0; for (int i = 0; i < 10; i++) { s += i; } }`)).toBe(
      ["s = 0", "(0...10).each do |i|", "  s += i", "end"].join("\n"),
    );
  });

  it("an INCLUSIVE bound becomes a two-dot range", () => {
    expect(out(`int main() { for (int i = 0; i <= 10; i++) { puts("x"); } }`)).toBe(
      ["(0..10).each do |i|", '  puts "x"', "end"].join("\n"),
    );
  });

  it("the bound is passed through, not shifted — that is the point of the mapping", () => {
    // Both loops run 11 times in C and 11 times here; neither bound is touched.
    expect(out(`int main() { int n = 4; for (int i = 0; i < n; i++) { puts("x"); } }`)).toBe(
      ["n = 4", "(0...n).each do |i|", '  puts "x"', "end"].join("\n"),
    );
    expect(out(`int main() { int n = 4; for (int i = 0; i <= n; i++) { puts("x"); } }`)).toBe(
      ["n = 4", "(0..n).each do |i|", '  puts "x"', "end"].join("\n"),
    );
  });

  it("a step other than 1 keeps the range and its dots", () => {
    // C visits 0,3,6,9 — and so does (0...10).step(3).
    expect(out(`int main() { for (int i = 0; i < 10; i += 3) { puts("x"); } }`)).toBe(
      ["(0...10).step(3) do |i|", '  puts "x"', "end"].join("\n"),
    );
  });

  it("counting down uses Integer#step, whose limit is inclusive", () => {
    expect(out(`int main() { for (int i = 10; i > 0; i--) { puts("x"); } }`)).toBe(
      ["10.step(1, -1) do |i|", '  puts "x"', "end"].join("\n"),
    );
    expect(out(`int main() { for (int i = 10; i >= 0; i--) { puts("x"); } }`)).toBe(
      ["10.step(0, -1) do |i|", '  puts "x"', "end"].join("\n"),
    );
  });

  it("warns that a block parameter is a fresh binding when C declared it outside", () => {
    const c = `int main() { int i; for (i = 0; i < 3; i++) { puts("x"); } printf("%d\\n", i); }`;
    expect(diags(c)).toContain(
      "Ruby backend: the block parameter 'i' is a fresh binding, so its value after the loop is unchanged.",
    );
  });
});

describe("ruby backend: arrays need no translation", () => {
  it("subscripts stay 0-based", () => {
    expect(out(`int main() { int a[5]; a[0] = 1; a[1] = a[0] + 2; int x = a[4]; }`)).toBe(
      ["a = Array.new(5, 0)", "a[0] = 1", "a[1] = a[0] + 2", "x = a[4]"].join("\n"),
    );
  });

  it("an array walked by a loop reads exactly as the C did", () => {
    const c = `int main() {
      int a[3];
      for (int i = 0; i < 3; i++) { a[i] = i * 10; }
      for (int i = 0; i < 3; i++) { printf("%d %d\\n", i, a[i]); }
    }`;
    expect(out(c)).toBe(
      [
        "a = Array.new(3, 0)",
        "(0...3).each do |i|",
        "  a[i] = i * 10",
        "end",
        "(0...3).each do |i|",
        '  puts "#{i} #{a[i]}"',
        "end",
      ].join("\n"),
    );
  });

  it("reports what it cannot represent: an initializer list, and char-array length", () => {
    expect(diags(`int main() { int a[] = {1, 2, 3}; }`)).toContain(
      "Ruby backend: the initializer list for 'a' did not survive parsing — check the array.",
    );
    expect(diags(`int main() { char s[10]; int n = strlen(s); }`)).toContain(
      "Ruby backend: 's' is a char array, not a String — '.length' counts slots.",
    );
  });
});

describe("ruby backend: operators", () => {
  it("integer division stays `/` — Ruby's Integer#/ already returns an Integer", () => {
    const c = `int main() { int a = 7; int b = 2; int c = a / b; double d = 7.0 / 2; }`;
    expect(out(c)).toBe(["a = 7", "b = 2", "c = a / b", "d = 7.0 / 2"].join("\n"));
  });

  it("but reports the one case where flooring parts company with C", () => {
    expect(diags(`int main() { int x = -7 / 2; }`)).toContain(
      "Ruby backend: Integer#/ floors where C truncates — they differ for negative operands.",
    );
  });

  it("re-derives parentheses from Ruby's table, where & binds tighter than ==", () => {
    // C reads this as `a & (b == c)`; Ruby would read the bare text as
    // `(a & b) == c`, so the parentheses have to come back.
    const c = `int main() { int a = 1; int b = 1; int c = 1; if (a & b == c) { puts("x"); } }`;
    expect(out(c)).toBe(
      ["a = 1", "b = 1", "c = 1", "if a & (b == c)", '  puts "x"', "end"].join("\n"),
    );
  });

  it("xor, shifts, && || ! and != all carry straight over", () => {
    const c = `int main() { int a = 1; int b = a ^ 2; int s = a << 3; bool p = true;
      if (p && !false || a != b) { puts("x"); } }`;
    expect(out(c)).toBe(
      [
        "a = 1",
        "b = a ^ 2",
        "s = a << 3",
        "p = true",
        "if p && !false || a != b",
        '  puts "x"',
        "end",
      ].join("\n"),
    );
  });

  it("the ternary is a real ternary", () => {
    expect(out(`int main() { int x = 5; int y = x > 3 ? 1 : 2; }`)).toBe(
      ["x = 5", "y = x > 3 ? 1 : 2"].join("\n"),
    );
  });

  it("a nested ternary keeps its grouping", () => {
    expect(out(`int main() { int x = 1; int y = x > 0 ? (x > 5 ? 2 : 3) : 4; }`)).toBe(
      ["x = 1", "y = x > 0 ? (x > 5 ? 2 : 3) : 4"].join("\n"),
    );
  });

  it("casts: to_i truncates toward zero as C does, (bool) is a test against 0", () => {
    const c = `int main() { double d = 7.5; int i = (int)d; double f = (double)i; int x = 2; bool b = (bool)x; }`;
    expect(out(c)).toBe(
      ["d = 7.5", "i = d.to_i", "f = i.to_f", "x = 2", "b = x != 0"].join("\n"),
    );
  });

  it("compound assignment is passed through unchanged", () => {
    expect(out(`int main() { int x = 1; x += 2; x *= 3; x ^= 1; x >>= 1; }`)).toBe(
      ["x = 1", "x += 2", "x *= 3", "x ^= 1", "x >>= 1"].join("\n"),
    );
  });

  it("`++` used for its value is reported, not guessed at", () => {
    expect(diags(`int main() { int i = 0; int j = i++; }`)).toContain(
      "Ruby backend: '++' used as a value has no Ruby form.",
    );
  });
});

describe("ruby backend: continue is next", () => {
  it("inside a range loop, where it is correct", () => {
    const c = `int main() { for (int i = 0; i < 10; i++) { if (i == 3) { continue; } printf("%d\\n", i); } }`;
    expect(out(c)).toBe(
      [
        "(0...10).each do |i|",
        "  if i == 3",
        "    next",
        "  end",
        "  puts i",
        "end",
      ].join("\n"),
    );
  });

  it("inside a desugared C for-loop it skips the update, and says so", () => {
    const c = `int main() { for (int i = 1; i < 100; i = i * 2) { if (i == 8) { continue; } puts("x"); } }`;
    expect(out(c)).toBe(
      [
        "i = 1",
        "while i < 100",
        "  if i == 8",
        "    next",
        "  end",
        '  puts "x"',
        "  i = i * 2",
        "end",
      ].join("\n"),
    );
    expect(diags(c)).toContain(
      "Ruby backend: `next` in this for-loop skips the update — the loop may not terminate.",
    );
  });

  it("inside a do/while it skips the guard, and says so", () => {
    const c = `int main() { int i = 0; do { i++; if (i == 2) { continue; } } while (i < 5); }`;
    expect(diags(c)).toContain(
      "Ruby backend: `next` in this do/while skips the condition test — the loop may not terminate.",
    );
  });

  it("break is break", () => {
    const c = `int main() { while (true) { break; } }`;
    expect(out(c)).toBe(["while true", "  break", "end"].join("\n"));
  });
});

describe("ruby backend: intrinsics", () => {
  it("printf with no conversions", () => {
    expect(out(`int main() { printf("hello\\n"); }`)).toBe('puts "hello"');
  });

  it("printf with arguments interpolates", () => {
    expect(out(`int main() { int n = 3; printf("%d items\\n", n); }`)).toBe(
      ["n = 3", 'puts "#{n} items"'].join("\n"),
    );
  });

  it("a format that is nothing but one conversion skips the quotes", () => {
    expect(out(`int main() { int n = 3; printf("%d\\n", n); }`)).toBe(["n = 3", "puts n"].join("\n"));
  });

  it("no trailing newline means print, because puts would add one", () => {
    expect(out(`int main() { int n = 3; printf("n = %d", n); }`)).toBe(
      ["n = 3", 'print "n = #{n}"'].join("\n"),
    );
  });

  it("a width or precision falls back to format, which interpolation cannot do", () => {
    expect(out(`int main() { double x = 1.5; printf("%5.2f\\n", x); }`)).toBe(
      ["x = 1.5", 'puts format("%5.2f", x)'].join("\n"),
    );
  });

  it("%% is a literal percent, and C length modifiers are stripped", () => {
    expect(out(`int main() { printf("%d%% done\\n", 50); }`)).toBe('puts "#{50}% done"');
    expect(out(`int main() { int n = 3; printf("%lld\\n", n); }`)).toBe(
      ["n = 3", "puts n"].join("\n"),
    );
  });

  it("puts, strlen, sqrt, pow, abs", () => {
    const c = `int main() { puts("hi"); double r = sqrt(2.0); double q = pow(2.0, 3.0); int a = abs(-4); }`;
    expect(out(c)).toBe(
      ['puts "hi"', "r = Math.sqrt(2.0)", "q = (2.0 ** 3.0)", "a = (-4).abs"].join("\n"),
    );
  });

  it("scanf reads with gets", () => {
    expect(out(`int main() { int n; scanf("%d", &n); }`)).toBe(["n = 0", "n = gets.to_i"].join("\n"));
    expect(out(`int main() { int a; int b; scanf("%d %d", &a, &b); }`)).toBe(
      ["a = 0", "b = 0", "a, b = gets.split.map(&:to_i)"].join("\n"),
    );
    expect(out(`int main() { double d; scanf("%lf", &d); }`)).toBe(
      ["d = 0.0", "d = gets.to_f"].join("\n"),
    );
  });

  it("malloc and free are reported rather than translated", () => {
    expect(diags(`int main() { int *p = malloc(4); free(p); }`)).toEqual([
      "Ruby backend: 'malloc' dropped — use an Array; Ruby manages memory.",
      "Ruby backend: 'free' dropped — Ruby is garbage-collected.",
    ]);
  });

  it("an unknown call stays a call", () => {
    expect(out(`int main() { int x = helper(1, 2); }`)).toBe("x = helper(1, 2)");
  });
});
