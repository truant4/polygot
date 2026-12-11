import { describe, it, expect } from "vitest";
import { compose } from "../core/pipeline";
import { cFrontend } from "../frontends/c";
import { javascriptBackend } from "./javascript";

const convert = compose(cFrontend, javascriptBackend);
const out = (c: string) => convert(c).code.trim();
const diags = (c: string) => convert(c).diagnostics.map((d) => d.message);

describe("javascript backend: structure", () => {
  it("a function with a return keeps its shape", () => {
    expect(out(`int add(int a, int b) { return a + b; }`)).toBe(
      ["function add(a, b) {", "  return a + b;", "}"].join("\n"),
    );
  });

  it("main flattens to top level and its trailing `return 0` disappears", () => {
    expect(out(`int main() { int x = 5; return 0; }`)).toBe("let x = 5;");
  });

  it("if / else if / else chains into `} else if (…) {`", () => {
    const c = `int main() {
  int n = 5;
  if (n < 0) { puts("neg"); } else if (n == 0) { puts("zero"); } else { puts("pos"); }
  return 0;
}`;
    expect(out(c)).toBe(
      [
        "let n = 5;",
        "if (n < 0) {",
        '  console.log("neg");',
        "} else if (n == 0) {",
        '  console.log("zero");',
        "} else {",
        '  console.log("pos");',
        "}",
      ].join("\n"),
    );
  });

  it("a counting for stays a counting for, with `<=` for an inclusive bound", () => {
    const c = `int main() {
  int total = 0;
  for (int i = 1; i <= 5; i++) { total = total + i; }
  printf("sum = %d\\n", total);
  return 0;
}`;
    expect(out(c)).toBe(
      [
        "let total = 0;",
        "for (let i = 1; i <= 5; i++) {",
        "  total = total + i;",
        "}",
        "console.log(`sum = ${total}`);",
      ].join("\n"),
    );
  });

  it("a descending for keeps its step", () => {
    expect(out(`int main() { for (int i = 10; i > 0; i -= 2) { puts("x"); } }`)).toBe(
      ["for (let i = 10; i > 0; i -= 2) {", '  console.log("x");', "}"].join("\n"),
    );
  });

  it("a for that isn't a clean range stays a real for-header", () => {
    expect(out(`int main() { int i; for (i = 0; i < 3; i = i * 2 + 1) { puts("x"); } }`)).toBe(
      ["let i = 0;", "for (i = 0; i < 3; i = i * 2 + 1) {", '  console.log("x");', "}"].join("\n"),
    );
  });

  it("while, with `n--` arriving as `-=`", () => {
    const c = `int factorial(int n) {
  int result = 1;
  while (n > 1) { result = result * n; n--; }
  return result;
}`;
    expect(out(c)).toBe(
      [
        "function factorial(n) {",
        "  let result = 1;",
        "  while (n > 1) {",
        "    result = result * n;",
        "    n -= 1;",
        "  }",
        "  return result;",
        "}",
      ].join("\n"),
    );
  });

  it("do/while survives as a do/while — the condition is not dropped", () => {
    expect(out(`int main() { int i = 0; do { puts("x"); i++; } while (i < 3); }`)).toBe(
      ["let i = 0;", "do {", '  console.log("x");', "  i += 1;", "} while (i < 3);"].join("\n"),
    );
  });

  it("an empty block is an empty block, not a filler statement", () => {
    expect(out(`int main() { while (1) {} }`)).toBe("while (1) {\n}");
  });

  it("break and continue pass straight through", () => {
    const c = `int main() { for (int i = 0; i < 5; i++) { if (i == 2) { continue; } break; } }`;
    expect(out(c)).toBe(
      [
        "for (let i = 0; i < 5; i++) {",
        "  if (i == 2) {",
        "    continue;",
        "  }",
        "  break;",
        "}",
      ].join("\n"),
    );
  });

  it("an empty module is a comment", () => {
    expect(convert("").code).toBe("// (nothing to translate)\n");
  });
});

describe("javascript backend: arrays", () => {
  it("a sized array allocates and fills", () => {
    const c = `int main() {
  int a[5];
  for (int i = 0; i < 5; i++) { a[i] = i * i; }
  printf("%d\\n", a[2]);
  return 0;
}`;
    expect(out(c)).toBe(
      [
        "let a = new Array(5).fill(0);",
        "for (let i = 0; i < 5; i++) {",
        "  a[i] = i * i;",
        "}",
        "console.log(a[2]);",
      ].join("\n"),
    );
  });

  it("an array of char fills with a string, not a zero", () => {
    expect(out(`int main() { char c[4]; }`)).toBe('let c = new Array(4).fill("");');
  });

  it("postfix ++ inside an index is kept — JS has the operator C does", () => {
    expect(out(`int main() { int i = 0; int a[3]; a[i++] = 1; }`)).toBe(
      ["let i = 0;", "let a = new Array(3).fill(0);", "a[i++] = 1;"].join("\n"),
    );
  });
});

describe("javascript backend: integer division", () => {
  // The whole reason this backend cannot be a pretty-printer: C's `/` on two
  // ints truncates and JavaScript's never does.
  it("two int operands truncate", () => {
    expect(out(`int main() { int a = 7; int b = 2; int c = a / b; }`)).toBe(
      ["let a = 7;", "let b = 2;", "let c = Math.trunc(a / b);"].join("\n"),
    );
  });

  it("NEGATIVE CASE: a double operand keeps true division", () => {
    const c = `int main() { double d = 3.5; int b = 2; double e = d / b; }`;
    expect(out(c)).toBe(["let d = 3.5;", "let b = 2;", "let e = d / b;"].join("\n"));
  });

  it("NEGATIVE CASE: a cast to double keeps true division and emits no cast", () => {
    // Every JS number is a double, so `(double)` has nothing to emit — but it
    // must still disable the truncation, which is read off the IR node.
    expect(out(`double avg(int sum, int n) { return (double)sum / n; }`)).toBe(
      ["function avg(sum, n) {", "  return sum / n;", "}"].join("\n"),
    );
  });

  it("a double LITERAL divisor keeps true division", () => {
    expect(out(`double half(int n) { return n / 2.0; }`)).toBe(
      ["function half(n) {", "  return n / 2.0;", "}"].join("\n"),
    );
  });

  it("truncation nests, because C truncates at every step", () => {
    const c = `int main() { int a = 20; int b = 3; int c = 2; int r = a / b / c; }`;
    expect(out(c)).toBe(
      ["let a = 20;", "let b = 3;", "let c = 2;", "let r = Math.trunc(Math.trunc(a / b) / c);"].join("\n"),
    );
  });

  it("`/=` on ints expands — there is no truncating compound assignment", () => {
    expect(out(`int main() { int n = 10; n /= 3; }`)).toBe(["let n = 10;", "n = Math.trunc(n / 3);"].join("\n"));
  });

  it("NEGATIVE CASE: `/=` on a double stays `/=`", () => {
    expect(out(`int main() { double x = 1.0; x /= 3; }`)).toBe(["let x = 1.0;", "x /= 3;"].join("\n"));
  });

  it("a function's declared return type makes its call site provable", () => {
    const c = `int half(int n) { return n / 2; }
int main() { int r = half(8) / 2; }`;
    expect(out(c)).toContain("let r = Math.trunc(half(8) / 2);");
  });

  it("a cast to int truncates toward zero, as C's does", () => {
    expect(out(`int main() { double d = 3.9; int t = (int)d; }`)).toBe(
      ["let d = 3.9;", "let t = Math.trunc(d);"].join("\n"),
    );
  });
});

describe("javascript backend: ternary and parentheses", () => {
  it("the ternary maps straight across", () => {
    expect(out(`int main() { int a = 1; int b = 2; int m = a > b ? a : b; }`)).toBe(
      ["let a = 1;", "let b = 2;", "let m = a > b ? a : b;"].join("\n"),
    );
  });

  it("a nested ternary needs no parentheses — JS's `?:` is right-associative", () => {
    const c = `int main() { int a = 1; int b = 2; int c = 3; int m = a > b ? a : b > c ? b : c; }`;
    expect(out(c)).toContain("let m = a > b ? a : b > c ? b : c;");
  });

  it("parentheses are re-derived, not remembered", () => {
    // The frontend threw the source's parentheses away; these come back only
    // because `+` binds looser than `%` in JS_PRECEDENCE.
    const c = `int main() { int a = 1; int b = 2; int c = 3; int r = (a + b) % c; int s = a + b % c; }`;
    expect(out(c)).toContain("let r = (a + b) % c;");
    expect(out(c)).toContain("let s = a + b % c;");
  });

  it("C's `&` looser than `==` is preserved, because JS agrees", () => {
    expect(out(`int main() { int a = 1; int b = 2; int c = 3; int q = a & b == c; }`)).toContain(
      "let q = a & b == c;",
    );
  });
});

describe("javascript backend: printf and friends", () => {
  it("printf with no arguments is a plain string", () => {
    expect(out(`int main() { printf("done\\n"); }`)).toBe('console.log("done");');
  });

  it("printf with one spec and nothing else logs the value directly", () => {
    expect(out(`int main() { int n = 3; printf("%d\\n", n); }`)).toBe(["let n = 3;", "console.log(n);"].join("\n"));
  });

  it("printf with arguments becomes a template literal", () => {
    const c = `int main() { int n = 3; printf("x=%d y=%d\\n", n, n); }`;
    expect(out(c)).toBe(["let n = 3;", "console.log(`x=${n} y=${n}`);"].join("\n"));
  });

  it("a format with no trailing newline uses write, since console.log adds one", () => {
    expect(out(`int main() { int n = 3; printf("at %d", n); }`)).toBe(
      ["let n = 3;", "process.stdout.write(`at ${n}`);"].join("\n"),
    );
  });

  it("%% is one literal percent", () => {
    expect(out(`int main() { printf("100%% sure\\n"); }`)).toBe('console.log("100% sure");');
  });

  it("a `$` in the format is escaped — it would open an interpolation", () => {
    expect(out(`int main() { int n = 5; printf("cost $%d\\n", n); }`)).toBe(
      ["let n = 5;", "console.log(`cost \\$${n}`);"].join("\n"),
    );
  });

  it("%c on an int converts the character code; on a char value it does not", () => {
    expect(out(`int main() { int k = 65; printf("[%c]\\n", k); }`)).toContain(
      "console.log(`[${String.fromCharCode(k)}]`);",
    );
    expect(out(`int main() { char c[4]; printf("%c\\n", c[0]); }`)).toContain("console.log(c[0]);");
  });

  it("puts adds its own newline via console.log", () => {
    expect(out(`int main() { puts("hi"); }`)).toBe('console.log("hi");');
  });

  it("the C maths and string intrinsics map to JS equivalents", () => {
    const c = `int main() { char *s = "hi"; int n = strlen(s); double x = sqrt(2.0); double y = pow(2.0, 3.0); int z = abs(-4); }`;
    expect(out(c)).toBe(
      [
        'let s = "hi";',
        "let n = s.length;",
        "let x = Math.sqrt(2.0);",
        "let y = Math.pow(2.0, 3.0);",
        "let z = Math.abs(-4);",
      ].join("\n"),
    );
  });
});

describe("javascript backend: what it cannot represent", () => {
  it("scanf is marked, not faked, and warns", () => {
    const c = `int main() { int n; scanf("%d", &n); printf("%d\\n", n); return 0; }`;
    expect(out(c)).toBe(
      [
        "let n = 0;",
        '// TODO(polyglot): scanf("%d", n)',
        "//   JavaScript has no format-directed stdin read. Use node:readline (async)",
        "//   or fs.readFileSync(0, \"utf8\") and parse n yourself.",
        "console.log(n);",
      ].join("\n"),
    );
    expect(diags(c)).toContain(
      "JavaScript backend: scanf has no equivalent — reading n is left as a TODO.",
    );
  });

  it("an early return in main is marked and warned — top level cannot return", () => {
    const c = `int main() { int n = 1; if (n < 0) { return 1; } puts("ok"); return 0; }`;
    expect(out(c)).toBe(
      [
        "let n = 1;",
        "if (n < 0) {",
        "  // polyglot: dropped `return 1` — top-level code cannot return.",
        "}",
        'console.log("ok");',
      ].join("\n"),
    );
    expect(diags(c)).toContain(
      "JavaScript backend: an early `return` in main was dropped — top-level code cannot return, so that exit path is gone.",
    );
  });

  it("malloc and free are dropped with a warning, and free leaves no dead code", () => {
    const c = `int main() { int *p = malloc(4); free(p); puts("x"); }`;
    expect(out(c)).toBe(["let p = null;", 'console.log("x");'].join("\n"));
    expect(diags(c)).toEqual([
      "JavaScript backend: 'malloc' dropped — JavaScript manages memory.",
      "JavaScript backend: 'free' dropped — JavaScript manages memory.",
    ]);
  });

  it("a `continue` that would skip a desugared for-update is reported", () => {
    // Reachable only when the update cannot sit in the for-header.
    const c = `int main() { int i = 0; for (i = 0; i < 3; printf("%d\\n", i)) { continue; } }`;
    expect(diags(c)).toContain(
      "JavaScript backend: `continue` in this for-loop skips the update — the loop may not terminate.",
    );
  });

  it("globals stay module-level — JS closes over them with no ceremony", () => {
    const c = `int counter = 0;
void bump() { counter = counter + 1; }
int main() { bump(); printf("%d\\n", counter); return 0; }`;
    expect(out(c)).toBe(
      [
        "let counter = 0;",
        "",
        "function bump() {",
        "  counter = counter + 1;",
        "}",
        "",
        "bump();",
        "console.log(counter);",
      ].join("\n"),
    );
  });

  it("an unmodeled statement is left as a visible TODO", () => {
    expect(out(`int main() { switch (1) { } }`)).toContain("// TODO: switch (1)");
  });
});
