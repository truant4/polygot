import { describe, it, expect } from "vitest";
import { compose } from "./core/pipeline";
import { cFrontend } from "./frontends/c";
import { pythonBackend } from "./backends/python";

// This drives the pipeline the live app now uses: lib/core/registry.ts maps
// "c->python" to exactly this composition, so a failure here is a failure in
// production, not in a migration branch.
const convert = compose(cFrontend, pythonBackend);
const py = (c: string) => convert(c).code.trim();

describe("pipeline: C -> IR -> Python", () => {
  // ✅ WORKED EXAMPLE — these pass now.
  it("VarDecl with initializers", () => {
    expect(py(`int main() { int x = 5; int y = 10; }`)).toBe("x = 5\ny = 10");
  });

  it("VarDecl without initializer uses the type's default", () => {
    expect(py(`int main() { int n; bool ok; }`)).toBe("n = 0\nok = False");
  });

  it("def with params (non-main keeps structure)", () => {
    // factorial's body is flat-parsed for now; the while loop isn't modeled yet,
    // so it shows up as a `# TODO` — proving the escape hatch works.
    expect(py(`int inc(int n) { int r = 1; }`)).toBe("def inc(n):\n    r = 1");
  });

  // These five mirror lib/legacy/c-to-python.test.js exactly: the composed
  // pipeline must reproduce the legacy transpiler's output before the registry
  // can be pointed at it.
  it("factorial: def, while, assign, return, n-- to n -= 1", () => {
    const c = `int factorial(int n) {
    int result = 1;
    while (n > 1) {
        result = result * n;
        n--;
    }
    return result;
}`;
    expect(py(c)).toBe(
      [
        "def factorial(n):",
        "    result = 1",
        "    while n > 1:",
        "        result = result * n",
        "        n -= 1",
        "    return result",
      ].join("\n"),
    );
  });

  it("booleans: && || ! to and/or/not, true to True, puts to print", () => {
    const c = `int main() {
    bool ok = true;
    if (ok && !false) {
        puts("yes");
    }
    return 0;
}`;
    expect(py(c)).toBe(
      ["ok = True", "if ok and not False:", '    print("yes")'].join("\n"),
    );
  });

  it("empty block: while (1) {} gets a pass body", () => {
    expect(py(`int main() { while (1) {} }`)).toBe("while 1:\n    pass");
  });

  it("for + if/else + printf to f-string, main flattened", () => {
    const c = `#include <stdio.h>
int main() {
    int total = 0;
    for (int i = 1; i <= 5; i++) {
        total = total + i;
        if (i % 2 == 0) {
            printf("%d is even\\n", i);
        } else {
            printf("%d is odd\\n", i);
        }
    }
    printf("sum = %d\\n", total);
    return 0;
}`;
    expect(py(c)).toBe(
      [
        "total = 0",
        "for i in range(1, 6):",
        "    total = total + i",
        "    if i % 2 == 0:",
        '        print(f"{i} is even")',
        "    else:",
        '        print(f"{i} is odd")',
        'print(f"sum = {total}")',
      ].join("\n"),
    );
  });

  it("descending for, 1-D array, scanf to input()", () => {
    const c = `int main() {
    int n;
    scanf("%d", &n);
    int a[n];
    for (int i = n - 1; i >= 0; i--) {
        a[i] = i * i;
    }
    printf("done\\n");
    return 0;
}`;
    expect(py(c)).toBe(
      [
        "n = 0",
        "n = int(input())",
        "a = [0] * n",
        "for i in range(n - 1, -1, -1):",
        "    a[i] = i * i",
        'print("done")',
      ].join("\n"),
    );
  });
});

describe("pipeline: what the legacy transpiler got wrong", () => {
  // Each of these produced wrong or non-Python output before the IR pipeline.
  it("integer division truncates like C, but only when both sides are integral", () => {
    expect(py(`int main() { int a = 7; int b = 2; int c = a / b; }`)).toBe(
      ["a = 7", "b = 2", "c = a // b"].join("\n"),
    );
    // A double operand must stay true division.
    expect(py(`int main() { double r = 1.0; int b = 2; double q = r / b; }`)).toBe(
      ["r = 1.0", "b = 2", "q = r / b"].join("\n"),
    );
  });

  it("do-while keeps its exit condition (legacy dropped it, looping forever)", () => {
    expect(py(`int main() { int i = 0; do { i++; } while (i < 3); }`)).toBe(
      ["i = 0", "while True:", "    i += 1", "    if not i < 3:", "        break"].join("\n"),
    );
  });

  it("ternary becomes a conditional expression, not raw C", () => {
    expect(py(`int main() { int n = 5; int m = n > 3 ? n : 0; }`)).toBe(
      ["n = 5", "m = n if n > 3 else 0"].join("\n"),
    );
  });

  it("re-parenthesises where C and Python disagree on precedence", () => {
    // C binds & looser than ==; Python binds it tighter. Meaning must survive.
    expect(py(`int main() { int a = 1; int b = 2; int c = 3; int r = a & b == c; }`)).toBe(
      ["a = 1", "b = 2", "c = 3", "r = a & (b == c)"].join("\n"),
    );
  });

  it("parses casts instead of losing the operand", () => {
    expect(py(`int main() { double x = 7.9; int n = (int)x; }`)).toBe(
      ["x = 7.9", "n = int(x)"].join("\n"),
    );
  });

  it("chains else-if into elif", () => {
    const c = `int main() { int x = 2;
      if (x == 1) { puts("one"); } else if (x == 2) { puts("two"); } else { puts("many"); } }`;
    expect(py(c)).toBe(
      [
        "x = 2",
        "if x == 1:",
        '    print("one")',
        "elif x == 2:",
        '    print("two")',
        "else:",
        '    print("many")',
      ].join("\n"),
    );
  });

  it("keeps multiplication in a declarator initializer", () => {
    // The legacy transpiler stripped every `*` in a declaration to remove
    // pointer stars, which silently ate multiplication: `int r = a * b` became
    // `r = a`. gcc prints 20 and 6 for this; anything else is a wrong answer.
    const out = py(
      "int main() { int a = 2; int b = 3; int c = 4;" +
        " int r = (a + b) * c; int s = a * b; return 0; }",
    );
    expect(out).toContain("r = (a + b) * c");
    expect(out).toContain("s = a * b");
  });

  it("warns instead of silently truncating a braced initializer", () => {
    // `{1, 2, 3}` has no IR representation yet, so the parser keeps only `1`.
    // That is tolerable only because it is reported.
    const res = convert("int main() { int a[3] = {1, 2, 3}; return 0; }");
    expect(res.diagnostics.some((d) => /braced initializer/.test(d.message))).toBe(true);
  });


  it("re-tests a mutated loop bound instead of freezing it in range()", () => {
    // C re-evaluates `i < n` every pass, so writing n inside the body changes
    // the trip count: gcc prints 0 1 2, not 0 1 2 3 4. range(n) would freeze
    // the bound at 5, so an unstable bound has to fall back to a while loop.
    const out = py("int main() { int n = 5; for (int i = 0; i < n; i++) { n = 3; } return 0; }");
    expect(out).toContain("while i < n:");
    expect(out).not.toContain("range(");
  });

  it("still uses range() when the bound is stable", () => {
    const out = py("int main() { int n = 5; for (int i = 0; i < n; i++) { int q = i; } return 0; }");
    expect(out).toContain("for i in range(n):");
  });

});
