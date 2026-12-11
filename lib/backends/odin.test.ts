import { describe, it, expect } from "vitest";
import { compose } from "../core/pipeline";
import { cFrontend } from "../frontends/c";
import { odinBackend } from "./odin";

const convert = compose(cFrontend, odinBackend);
const out = (c: string) => convert(c).code.trim();
const diags = (c: string) => convert(c).diagnostics.map((d) => d.message);

/** Odin is tab-indented, as its own core library is. */
const T1 = "\t";
const T2 = "\t\t";

describe("odin backend: structure", () => {
  it("the emitted code always ends with exactly one newline", () => {
    for (const src of [``, `int x = 1;`, `int main() { return 0; }`]) {
      const code = convert(src).code;
      expect(code.endsWith("\n")).toBe(true);
      expect(code.endsWith("\n\n")).toBe(false);
    }
  });

  it("emits an empty module as a comment, with no package line", () => {
    expect(out(``)).toBe("// (nothing to translate)");
  });

  it("every file names its package", () => {
    expect(out(`int main() { return 0; }`)).toBe(["package main", "", "main :: proc() {", "}"].join("\n"));
  });

  it("main becomes `main :: proc()` and its `return 0` is dropped", () => {
    expect(out(`int main() { int x = 5; return 0; }`)).toBe(
      ["package main", "", "main :: proc() {", `${T1}x: int = 5`, "}"].join("\n"),
    );
  });

  it("a function becomes `name :: proc(a: int) -> int`", () => {
    expect(out(`int add(int a, int b) { return a + b; }`)).toBe(
      ["package main", "", "add :: proc(a: int, b: int) -> int {", `${T1}return a + b`, "}"].join("\n"),
    );
  });

  it("a void function has no return type", () => {
    expect(out(`void greet(int n) { puts("hi"); }`)).toContain("greet :: proc(n: int) {");
  });

  it("imports appear only when something needs them", () => {
    expect(out(`int add(int a, int b) { return a + b; }`)).not.toContain("import");
    expect(out(`int main() { puts("hi"); }`)).toContain('import "core:fmt"');
    expect(out(`int main() { double r = sqrt(2.0); }`)).toContain('import "core:math"');
  });

  it("declarations are `name: type = value`, and Odin's zero value needs no help", () => {
    expect(out(`int main() { int i; double d; float f; char c; bool b; int k = 3; }`)).toBe(
      [
        "package main",
        "",
        "main :: proc() {",
        `${T1}i: int`,
        `${T1}d: f64`,
        `${T1}f: f32`,
        `${T1}c: u8`,
        `${T1}b: bool`,
        `${T1}k: int = 3`,
        "}",
      ].join("\n"),
    );
  });

  it("statements carry no semicolons", () => {
    expect(out(`int main() { int x = 1; x += 1; }`)).not.toContain(";");
  });
});

describe("odin backend: parameters are immutable", () => {
  it("an assigned parameter is taken as `n_in` and shadowed", () => {
    const c = `int factorial(int n) {
    int result = 1;
    while (n > 1) {
        result = result * n;
        n--;
    }
    return result;
}`;
    expect(out(c)).toBe(
      [
        "package main",
        "",
        "factorial :: proc(n_in: int) -> int {",
        `${T1}n := n_in`,
        `${T1}result: int = 1`,
        `${T1}for n > 1 {`,
        `${T2}result = result * n`,
        `${T2}n -= 1`,
        `${T1}}`,
        `${T1}return result`,
        "}",
      ].join("\n"),
    );
    expect(diags(c).join(" ")).toContain("assigns to its parameter 'n', which Odin forbids");
  });

  it("an unwritten parameter keeps its name", () => {
    expect(out(`int add(int a, int b) { return a + b; }`)).toContain("proc(a: int, b: int)");
  });
});

describe("odin backend: control flow", () => {
  it("if / else if / else", () => {
    const c = `int main() {
    int x = 5;
    if (x > 10) { puts("big"); }
    else if (x > 3) { puts("mid"); }
    else { puts("small"); }
}`;
    expect(out(c)).toBe(
      [
        "package main",
        "",
        'import "core:fmt"',
        "",
        "main :: proc() {",
        `${T1}x: int = 5`,
        `${T1}if x > 10 {`,
        `${T2}fmt.println("big")`,
        `${T1}} else if x > 3 {`,
        `${T2}fmt.println("mid")`,
        `${T1}} else {`,
        `${T2}fmt.println("small")`,
        `${T1}}`,
        "}",
      ].join("\n"),
    );
  });

  it("a counting for uses Odin's range form", () => {
    const c = `int main() { int t = 0; for (int i = 0; i < 10; i++) { t += i; } }`;
    expect(out(c)).toContain(`${T1}for i in 0..<10 {`);
  });

  it("an inclusive bound uses `..=`", () => {
    const c = `int main() { int t = 0; for (int i = 0; i <= 10; i++) { t += i; } }`;
    expect(out(c)).toContain("for i in 0..=10 {");
  });

  it("a step or a descending loop falls back to the three-clause form, since Odin ranges only count up by one", () => {
    const stepped = `int main() { int t = 0; for (int i = 0; i <= 10; i += 2) { t += i; } }`;
    expect(out(stepped)).toContain("for i := 0; i <= 10; i += 2 {");
    const down = `int main() { int t = 0; for (int i = 9; i >= 0; i--) { t += i; } }`;
    expect(out(down)).toContain("for i := 9; i >= 0; i -= 1 {");
  });

  it("there is no `while` keyword: a one-clause `for` is the while loop", () => {
    const c = `int main() { int n = 10; while (n > 0) { n -= 1; } }`;
    expect(out(c)).toContain(`${T1}for n > 0 {`);
  });

  it("do/while becomes `for { }` with a trailing guard, condition intact", () => {
    const c = `int main() { int i = 0; do { i++; } while (i < 5); }`;
    expect(out(c)).toBe(
      [
        "package main",
        "",
        "main :: proc() {",
        `${T1}i: int = 0`,
        `${T1}for {`,
        `${T2}i += 1`,
        `${T2}if !(i < 5) {`,
        `${T2}${T1}break`,
        `${T2}}`,
        `${T1}}`,
        "}",
      ].join("\n"),
    );
  });

  it("a C-style for keeps all three clauses, so `continue` cannot skip the update", () => {
    const c = `int main() { for (int i = 1; i < 100; i = i * 2) { continue; } }`;
    expect(out(c)).toBe(
      [
        "package main",
        "",
        "main :: proc() {",
        `${T1}for i := 1; i < 100; i = i * 2 {`,
        `${T2}continue`,
        `${T1}}`,
        "}",
      ].join("\n"),
    );
  });

  it("a for whose counter was declared earlier assigns in the init clause", () => {
    const c = `int main() { int i; for (i = 1; i < 100; i = i * 2) { puts("x"); } }`;
    const code = out(c);
    expect(code).toContain(`${T1}i: int`);
    expect(code).toContain("for i = 1; i < 100; i = i * 2 {");
  });
});

describe("odin backend: conditions are bool", () => {
  it("`while (n)` becomes `for n != 0`", () => {
    expect(out(`int main() { int n = 3; while (n) { n -= 1; } }`)).toContain(`${T1}for n != 0 {`);
  });

  it("`!n` on an integer becomes `n == 0`", () => {
    expect(out(`int main() { int n = 0; if (!n) { puts("z"); } }`)).toContain("if n == 0 {");
  });

  it("`!ok` on a bool stays `!ok`", () => {
    expect(out(`int main() { bool ok = true; if (!ok) { puts("z"); } }`)).toContain("if !ok {");
  });
});

describe("odin backend: expressions", () => {
  it("integer division and remainder are left alone — Odin's `/` and `%` match C's", () => {
    const c = `int main() { int a = 7; int b = 2; int c = a / b; int m = a % b; }`;
    const code = out(c);
    expect(code).toContain(`${T1}c: int = a / b`);
    expect(code).toContain(`${T1}m: int = a % b`);
  });

  it("a float division promotes the integer literal, as C did implicitly", () => {
    expect(out(`int main() { double d = 7.0 / 2; }`)).toContain(`${T1}d: f64 = 7.0 / 2.0`);
  });

  it("the ternary survives as Odin's own", () => {
    expect(out(`int max(int a, int b) { return a > b ? a : b; }`)).toContain("return a > b ? a : b");
  });

  it("parentheses are re-derived from ODIN's table, where `|` is additive and `&` multiplicative", () => {
    // C reads these as `a | (b + c)` and `a << (b + c)`; Odin's own table puts
    // `|` at the additive level and the shifts at the multiplicative one, so
    // both regroup unless the parentheses are put back.
    const c = `int main() { int a = 1; int b = 2; int c = 3; int q = a | b + c; int sh = a << b + c; }`;
    const code = out(c);
    expect(code).toContain(`${T1}q: int = a | (b + c)`);
    expect(code).toContain(`${T1}sh: int = a << (b + c)`);
  });

  it("`a & b == c` keeps C's grouping, and the bool is spelled out", () => {
    const c = `int main() { int a = 1; int b = 2; int c = 3; int r = a & b == c; }`;
    expect(out(c)).toContain(`${T1}r: int = a & (b == c ? 1 : 0)`);
    expect(diags(c).join(" ")).toContain("no bool→number conversion");
  });

  it("C's `^` is Odin's `~`, and `^=` is `~=`", () => {
    const c = `int main() { int a = 1; int b = 2; int x = a ^ b; a ^= b; }`;
    const code = out(c);
    expect(code).toContain(`${T1}x: int = a ~ b`);
    expect(code).toContain(`${T1}a ~= b`);
  });

  it("casts are conversions, and they truncate toward zero like C's", () => {
    const c = `int main() { double d = 3.9; int i = (int)d; double back = (double)i; }`;
    const code = out(c);
    expect(code).toContain(`${T1}i: int = int(d)`);
    expect(code).toContain(`${T1}back: f64 = f64(i)`);
  });

  it("an index needs no conversion — Odin indexes with any integer type", () => {
    const c = `int main() { int a[4]; int i = 1; a[i] = a[i + 1]; }`;
    expect(out(c)).toContain(`${T1}a[i] = a[i + 1]`);
  });

  it("a C name that is an Odin keyword is renamed, because Odin has no escape form", () => {
    const c = `int main() { int map = 1; int in = 2; map += in; }`;
    const code = out(c);
    expect(code).toContain(`${T1}map_: int = 1`);
    expect(code).toContain(`${T1}map_ += in_`);
    expect(diags(c).join(" ")).toContain("is an Odin keyword");
  });
});

describe("odin backend: arrays", () => {
  it("a constant size is a fixed array, zero-initialized by the language", () => {
    expect(out(`int main() { int a[5]; a[0] = 1; }`)).toContain(`${T1}a: [5]int`);
  });

  it("a runtime size is a make/delete pair", () => {
    const c = `int main() { int n = 8; int a[n]; a[1] = 3; }`;
    const code = out(c);
    expect(code).toContain(`${T1}a := make([]int, n)`);
    expect(code).toContain(`${T1}defer delete(a)`);
  });
});

describe("odin backend: printf", () => {
  it("printf keeps C's format string, because Odin's verbs are C's", () => {
    const c = `int main() { int n = 3; double r = 1.5; printf("%d items at %.2f\\n", n, r); }`;
    expect(out(c)).toContain('fmt.printf("%d items at %.2f\\n", n, r)');
  });

  it("printf with no arguments and no conversions becomes println", () => {
    expect(out(`int main() { printf("hello world\\n"); }`)).toContain('fmt.println("hello world")');
  });

  it("without a trailing newline it becomes print, not println", () => {
    expect(out(`int main() { printf("no newline"); }`)).toContain('fmt.print("no newline")');
  });

  it("a format with conversions stays printf even with no trailing newline", () => {
    expect(out(`int main() { printf("x = %d", 1); }`)).toContain('fmt.printf("x = %d", 1)');
  });

  it("%c takes a rune, since C's char arrived as a u8", () => {
    const c = `int main() { char ch = 'a'; printf("%c\\n", ch); }`;
    const code = out(c);
    expect(code).toContain(`${T1}ch: u8 = 'a'`);
    expect(code).toContain('fmt.printf("%c\\n", rune(ch))');
  });

  it("puts becomes println", () => {
    expect(out(`int main() { puts("yes"); }`)).toContain('fmt.println("yes")');
  });
});

describe("odin backend: globals and diagnostics", () => {
  it("a global is a package-level variable", () => {
    const c = `int counter = 0;
int bump(void) { return counter + 1; }`;
    expect(out(c)).toBe(
      [
        "package main",
        "",
        "counter: int = 0",
        "",
        "bump :: proc() -> int {",
        `${T1}return counter + 1`,
        "}",
      ].join("\n"),
    );
  });

  it("scanf has no core:fmt counterpart and leaves a TODO plus a diagnostic", () => {
    const c = `int main() { int n; scanf("%d", &n); }`;
    expect(out(c)).toContain("// TODO: read n from stdin");
    expect(diags(c).join(" ")).toContain("has no counterpart in core:fmt");
  });

  it("malloc is dropped with a diagnostic", () => {
    expect(diags(`int main() { int x = malloc(4); }`).join(" ")).toContain("'malloc' dropped");
  });

  it("an unmodeled statement is left as a visible TODO", () => {
    expect(out(`int main() { int f(int); }`)).toContain("// TODO:");
  });

  it("sqrt and pow route through core:math", () => {
    const c = `int main() { double r = sqrt(2.0); double p = pow(2.0, 3.0); }`;
    const code = out(c);
    expect(code).toContain('import "core:math"');
    expect(code).toContain("math.sqrt(2.0)");
    expect(code).toContain("math.pow(2.0, 3.0)");
  });
});
