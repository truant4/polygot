import { describe, it, expect } from "vitest";
import { compose } from "../core/pipeline";
import { cFrontend } from "../frontends/c";
import { zigBackend } from "./zig";

const convert = compose(cFrontend, zigBackend);
const out = (c: string) => convert(c).code.trim();
const diags = (c: string) => convert(c).diagnostics.map((d) => d.message);

describe("zig backend: structure", () => {
  it("the emitted code always ends with exactly one newline", () => {
    for (const src of [``, `int x = 1;`, `int main() { return 0; }`]) {
      const code = convert(src).code;
      expect(code.endsWith("\n")).toBe(true);
      expect(code.endsWith("\n\n")).toBe(false);
    }
  });

  it("emits an empty module as a comment", () => {
    expect(out(``)).toBe("// (nothing to translate)");
  });

  it("main becomes `pub fn main() void` and its `return 0` is dropped", () => {
    expect(out(`int main() { int x = 5; return 0; }`)).toBe(
      ["pub fn main() void {", "    const x: i32 = 5;", "}"].join("\n"),
    );
  });

  it("a function with a return has no arrow before its type", () => {
    expect(out(`int add(int a, int b) { return a + b; }`)).toBe(
      ["fn add(a: i32, b: i32) i32 {", "    return a + b;", "}"].join("\n"),
    );
  });

  it("the std import appears only when something needs it", () => {
    expect(out(`int add(int a, int b) { return a + b; }`)).not.toContain("@import");
    expect(out(`int main() { puts("hi"); }`)).toBe(
      [
        'const std = @import("std");',
        "",
        "pub fn main() void {",
        '    std.debug.print("hi\\n", .{});',
        "}",
      ].join("\n"),
    );
  });

  it("every type is written out explicitly", () => {
    expect(out(`int main() { int i; double d; float f; char c; bool b; }`)).toBe(
      [
        "pub fn main() void {",
        "    const i: i32 = 0;",
        "    const d: f64 = 0.0;",
        "    const f: f32 = 0.0;",
        "    const c: u8 = 0;",
        "    const b: bool = false;",
        "}",
      ].join("\n"),
    );
  });
});

describe("zig backend: var vs const", () => {
  it("a written binding is `var`, an untouched one is `const`", () => {
    // Zig checks this in both directions: a `var` that is never mutated is an
    // error, not a lint.
    expect(out(`int main() { int total = 0; int limit = 10; total += limit; }`)).toBe(
      [
        "pub fn main() void {",
        "    var total: i32 = 0;",
        "    const limit: i32 = 10;",
        "    total += limit;",
        "}",
      ].join("\n"),
    );
  });

  it("an assigned parameter is renamed and shadowed, because Zig parameters are immutable", () => {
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
        "fn factorial(n_in: i32) i32 {",
        "    var n: i32 = n_in;",
        "    var result: i32 = 1;",
        "    while (n > 1) {",
        "        result = result * n;",
        "        n -= 1;",
        "    }",
        "    return result;",
        "}",
      ].join("\n"),
    );
    expect(diags(c).join(" ")).toContain("assigns to its parameter 'n', which Zig forbids");
  });

  it("an unwritten parameter keeps its own name", () => {
    expect(out(`int add(int a, int b) { return a + b; }`)).toContain("fn add(a: i32, b: i32)");
  });
});

describe("zig backend: control flow", () => {
  it("if / else if / else", () => {
    const c = `int main() {
    int x = 5;
    if (x > 10) { puts("big"); }
    else if (x > 3) { puts("mid"); }
    else { puts("small"); }
}`;
    expect(out(c)).toBe(
      [
        'const std = @import("std");',
        "",
        "pub fn main() void {",
        "    const x: i32 = 5;",
        "    if (x > 10) {",
        '        std.debug.print("big\\n", .{});',
        "    } else if (x > 3) {",
        '        std.debug.print("mid\\n", .{});',
        "    } else {",
        '        std.debug.print("small\\n", .{});',
        "    }",
        "}",
      ].join("\n"),
    );
  });

  it("a counting for becomes a while with a continue expression, keeping the i32 counter", () => {
    const c = `int main() { int t = 0; for (int i = 0; i < 10; i++) { t += i; } }`;
    expect(out(c)).toBe(
      [
        "pub fn main() void {",
        "    var t: i32 = 0;",
        "    var i: i32 = 0;",
        "    while (i < 10) : (i += 1) {",
        "        t += i;",
        "    }",
        "}",
      ].join("\n"),
    );
  });

  it("an inclusive bound and a step land in the condition and the continue expression", () => {
    const c = `int main() { int t = 0; for (int i = 0; i <= 10; i += 2) { t += i; } }`;
    const code = out(c);
    expect(code).toContain("var i: i32 = 0;");
    expect(code).toContain("while (i <= 10) : (i += 2) {");
  });

  it("a descending loop counts down", () => {
    const c = `int main() { int t = 0; for (int i = 9; i >= 0; i--) { t += i; } }`;
    expect(out(c)).toContain("while (i >= 0) : (i -= 1) {");
  });

  it("a reused counter gets a block of its own, because Zig has no shadowing", () => {
    const c = `int main() {
    int t = 0;
    for (int i = 0; i < 3; i++) { t += i; }
    for (int i = 0; i < 3; i++) { t += i; }
}`;
    expect(out(c)).toBe(
      [
        "pub fn main() void {",
        "    var t: i32 = 0;",
        "    var i: i32 = 0;",
        "    while (i < 3) : (i += 1) {",
        "        t += i;",
        "    }",
        "    {",
        "        var i: i32 = 0;",
        "        while (i < 3) : (i += 1) {",
        "            t += i;",
        "        }",
        "    }",
        "}",
      ].join("\n"),
    );
  });

  it("a while loop keeps its condition", () => {
    const c = `int main() { int n = 10; while (n > 0) { n -= 1; } }`;
    expect(out(c)).toContain("while (n > 0) {");
  });

  it("do/while becomes `while (true)` with a trailing guard, condition intact", () => {
    const c = `int main() { int i = 0; do { i++; } while (i < 5); }`;
    expect(out(c)).toBe(
      [
        "pub fn main() void {",
        "    var i: i32 = 0;",
        "    while (true) {",
        "        i += 1;",
        "        if (!(i < 5)) break;",
        "    }",
        "}",
      ].join("\n"),
    );
  });

  it("a C-style for maps onto the continue expression with no desugaring", () => {
    // The payoff: `continue` cannot skip the update here, unlike in Rust or Python.
    const c = `int main() { int i = 1; for (; i < 100; i = i * 2) { continue; } }`;
    expect(out(c)).toBe(
      [
        "pub fn main() void {",
        "    var i: i32 = 1;",
        "    while (i < 100) : (i = i * 2) {",
        "        continue;",
        "    }",
        "}",
      ].join("\n"),
    );
  });
});

describe("zig backend: conditions are bool", () => {
  it("`while (n)` becomes `while (n != 0)`", () => {
    expect(out(`int main() { int n = 3; while (n) { n -= 1; } }`)).toContain("while (n != 0) {");
  });

  it("`!n` on an integer becomes `n == 0`", () => {
    expect(out(`int main() { int n = 0; if (!n) { puts("z"); } }`)).toContain("if (n == 0) {");
  });

  it("`!ok` on a bool stays `!ok`", () => {
    expect(out(`int main() { bool ok = true; if (!ok) { puts("z"); } }`)).toContain("if (!ok) {");
  });

  it("&& and || become `and` and `or`", () => {
    const c = `int main() { bool a = true; bool b = false; if (a && !b) { puts("y"); } }`;
    expect(out(c)).toContain("if (a and !b) {");
  });
});

describe("zig backend: integer division is a builtin", () => {
  it("integral `/` becomes @divTrunc and `%` becomes @rem", () => {
    // Signed `/` and `%` are NOT operators in Zig; C truncates toward zero.
    const c = `int main() { int a = 7; int b = 2; int c = a / b; int m = a % b; }`;
    const code = out(c);
    expect(code).toContain("const c: i32 = @divTrunc(a, b);");
    expect(code).toContain("const m: i32 = @rem(a, b);");
  });

  it("float division keeps the operator", () => {
    expect(out(`int main() { double d = 7.0 / 2; }`)).toContain("const d: f64 = 7.0 / 2.0;");
  });
});

describe("zig backend: expressions", () => {
  it("the ternary becomes an if-expression", () => {
    expect(out(`int max(int a, int b) { return a > b ? a : b; }`)).toContain(
      "return if (a > b) a else b;",
    );
  });

  it("parentheses are re-derived from ZIG's table, where `&` binds tighter than `==`", () => {
    // C reads `a & b == c` as `a & (b == c)`; Zig would read `(a & b) == c`.
    // The bool also has to become an integer before `&` will take it.
    const c = `int main() { int a = 1; int b = 2; int c = 3; int r = a & b == c; }`;
    expect(out(c)).toContain("const r: i32 = a & @as(i32, @intFromBool(b == c));");
  });

  it("casts pick the one builtin that fits the source type", () => {
    const c = `int main() { double d = 3.9; int i = (int)d; double back = (double)i; }`;
    const code = out(c);
    expect(code).toContain("const i: i32 = @as(i32, @intFromFloat(d));");
    expect(code).toContain("const back: f64 = @as(f64, @floatFromInt(i));");
  });

  it("a non-literal index is @intCast to usize", () => {
    const c = `int main() { int a[4]; int i = 1; a[i] = a[i + 1]; a[2] = 0; }`;
    const code = out(c);
    expect(code).toContain("a[@intCast(i)] = a[@intCast(i + 1)];");
    expect(code).toContain("a[2] = 0;");
  });

  it("C's `~n` stays `~n`", () => {
    expect(out(`int main() { int n = 1; int m = ~n; }`)).toContain("const m: i32 = ~n;");
  });

  it("a C name that is a Zig keyword is quoted", () => {
    const c = `int main() { int var = 1; int defer = 2; var += defer; }`;
    const code = out(c);
    expect(code).toContain('var @"var": i32 = 1;');
    expect(code).toContain('@"var" += @"defer";');
  });
});

describe("zig backend: arrays", () => {
  it("a constant size is a real array", () => {
    const c = `int main() { int a[5]; a[0] = 1; }`;
    expect(out(c)).toContain("var a: [5]i32 = [_]i32{0} ** 5;");
  });

  it("a runtime size needs an allocator, and says so", () => {
    const c = `int main() { int n = 8; int a[n]; a[1] = 3; }`;
    const code = out(c);
    expect(code).toContain("var a: []i32 = std.heap.page_allocator.alloc(i32, @intCast(n)) catch unreachable;");
    expect(code).toContain("defer std.heap.page_allocator.free(a);");
    expect(diags(c).join(" ")).toContain("cannot stack-allocate");
  });
});

describe("zig backend: printf", () => {
  it("printf becomes std.debug.print with a tuple", () => {
    const c = `int main() { int n = 3; printf("%d items\\n", n); }`;
    expect(out(c)).toContain('std.debug.print("{d} items\\n", .{n});');
  });

  it("printf with no arguments still needs the empty tuple", () => {
    expect(out(`int main() { printf("hello world\\n"); }`)).toContain(
      'std.debug.print("hello world\\n", .{});',
    );
  });

  it("the trailing newline is kept, because Zig's print adds none", () => {
    expect(out(`int main() { printf("x = %d", 1); }`)).toContain('std.debug.print("x = {d}", .{1});');
  });

  it("a precision spec becomes Zig's own", () => {
    const c = `int main() { double r = 1.5; printf("%.2f\\n", r); }`;
    expect(out(c)).toContain('std.debug.print("{d:.2}\\n", .{r});');
  });

  it("%s and %c pick the right specifier", () => {
    const c = `int main() { char ch = 'a'; printf("%c\\n", ch); }`;
    expect(out(c)).toContain('std.debug.print("{c}\\n", .{ch});');
  });

  it("%% is a literal percent and braces are escaped", () => {
    expect(out(`int main() { printf("100%% {ok}\\n"); }`)).toContain(
      'std.debug.print("100% {{ok}}\\n", .{});',
    );
  });

  it("puts adds the newline printf's format string carried", () => {
    expect(out(`int main() { puts("yes"); }`)).toContain('std.debug.print("yes\\n", .{});');
  });

  it("the stdout/stderr difference is reported once", () => {
    const c = `int main() { puts("a"); puts("b"); }`;
    expect(diags(c).filter((m) => m.includes("stderr"))).toHaveLength(1);
  });
});

describe("zig backend: globals and diagnostics", () => {
  it("a global is a file-scope const when nothing writes to it", () => {
    const c = `int counter = 0;
int bump(void) { return counter + 1; }`;
    expect(out(c)).toBe(
      ["const counter: i32 = 0;", "", "fn bump() i32 {", "    return counter + 1;", "}"].join("\n"),
    );
  });

  it("a written global becomes a file-scope var — no `unsafe` needed", () => {
    const c = `int counter = 0;
int main() { counter = 1; }`;
    expect(out(c)).toContain("var counter: i32 = 0;");
  });

  it("scanf has no Zig form and leaves a TODO plus a diagnostic", () => {
    const c = `int main() { int n; scanf("%d", &n); }`;
    expect(out(c)).toContain("// TODO: read n from stdin");
    expect(diags(c).join(" ")).toContain("has no Zig equivalent");
  });

  it("malloc is dropped with a diagnostic", () => {
    expect(diags(`int main() { int x = malloc(4); }`).join(" ")).toContain("'malloc' dropped");
  });

  it("an unmodeled statement is left as a visible TODO", () => {
    expect(out(`int main() { int f(int); }`)).toContain("// TODO:");
  });
});
