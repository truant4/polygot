import { describe, it, expect } from "vitest";
import { compose } from "../core/pipeline";
import { cFrontend } from "../frontends/c";
import { javascriptBackend } from "./javascript";
import { typescriptBackend } from "./typescript";

const convert = compose(cFrontend, typescriptBackend);
const out = (c: string) => convert(c).code.trim();
const diags = (c: string) => convert(c).diagnostics.map((d) => d.message);
const js = (c: string) => compose(cFrontend, javascriptBackend)(c).code.trim();

describe("typescript backend: the type annotations ARE the difference", () => {
  // typescript.ts shares javascript.ts's emitter, so this is the one thing
  // that must not be inherited. If these pass trivially, the backend is a
  // duplicate id over identical output and earns its keep nowhere.
  it("the same C produces different TypeScript and JavaScript", () => {
    const c = `int add(int a, int b) { return a + b; }`;
    expect(out(c)).not.toBe(js(c));
    expect(out(c)).toBe(["function add(a: number, b: number): number {", "  return a + b;", "}"].join("\n"));
    expect(js(c)).toBe(["function add(a, b) {", "  return a + b;", "}"].join("\n"));
  });

  it("every C scalar type reaches the output", () => {
    const c = `double half(int n) { return n / 2.0; }
char grade(int s) { return 'A'; }
bool ok(int n) { return true; }
void noop() { }`;
    expect(out(c)).toBe(
      [
        "function half(n: number): number {",
        "  return n / 2.0;",
        "}",
        "",
        "function grade(s: number): string {",
        '  return "A";',
        "}",
        "",
        "function ok(n: number): boolean {",
        "  return true;",
        "}",
        "",
        "function noop(): void {",
        "}",
      ].join("\n"),
    );
  });

  it("declarations are annotated from the IR, not inferred from the initializer", () => {
    expect(out(`int main() { int x = 5; bool f; char c; }`)).toBe(
      ["let x: number = 5;", "let f: boolean = false;", 'let c: string = "";'].join("\n"),
    );
  });

  it("an array carries an element type at the declaration AND the allocation", () => {
    const c = `int main() { int a[5]; char c[4]; }`;
    expect(out(c)).toBe(
      ["let a: number[] = new Array<number>(5).fill(0);", 'let c: string[] = new Array<string>(4).fill("");'].join(
        "\n",
      ),
    );
    // `new Array(5)` alone would infer `any[]`; the type argument is load-bearing.
    expect(js(c)).toContain("new Array(5).fill(0)");
  });

  it("a loop counter is annotated too — C declared its type", () => {
    expect(out(`int main() { for (int i = 0; i < 3; i++) { puts("x"); } }`)).toBe(
      ["for (let i: number = 0; i < 3; i++) {", '  console.log("x");', "}"].join("\n"),
    );
  });

  it("globals are annotated", () => {
    const c = `int counter = 0;
void bump() { counter = counter + 1; }`;
    expect(out(c)).toBe(
      ["let counter: number = 0;", "", "function bump(): void {", "  counter = counter + 1;", "}"].join("\n"),
    );
  });
});

describe("typescript backend: T.Unknown", () => {
  // The documented decision: a parameter must be annotated (implicit `any` is
  // an error under `strict`), so it gets `unknown` and a warning; a return
  // type can be left to inference, so it is.
  it("an unrecoverable parameter type becomes `unknown`, and warns", () => {
    const c = `int mask(unsigned n) { return n; }`;
    expect(out(c)).toBe(["function mask(n: unknown): number {", "  return n;", "}"].join("\n"));
    expect(diags(c)).toContain(
      "TypeScript backend: a parameter's C type was not recoverable — annotated `unknown`, which will not compile until it is narrowed.",
    );
  });

  it("an unrecoverable return type is omitted for inference, and warns", () => {
    const c = `unsigned int blend(int n) { return n; }`;
    expect(out(c)).toBe(["function blend(n: number) {", "  return n;", "}"].join("\n"));
    expect(diags(c)).toContain(
      "TypeScript backend: a return type was not recoverable — left unannotated for inference.",
    );
  });

  it("a pointer cast emits nothing but the operand", () => {
    // `(char *)a` carries T.Unknown: there is nothing a managed target can
    // say about a pointer, so the cast disappears and the operand survives.
    // (In a declarator the frontend strips the `*` first, so this has to be
    // read in an expression position to reach T.Unknown at all.)
    expect(out(`int main() { int a = 5; puts((char *)a); }`)).toBe(
      ["let a: number = 5;", "console.log(a);"].join("\n"),
    );
  });
});

describe("typescript backend: inherited runtime semantics still hold", () => {
  it("integer division truncates", () => {
    expect(out(`int main() { int a = 7; int b = 2; int c = a / b; }`)).toBe(
      ["let a: number = 7;", "let b: number = 2;", "let c: number = Math.trunc(a / b);"].join("\n"),
    );
  });

  it("NEGATIVE CASE: a double operand keeps true division", () => {
    expect(out(`int main() { double d = 3.5; int b = 2; double e = d / b; }`)).toBe(
      ["let d: number = 3.5;", "let b: number = 2;", "let e: number = d / b;"].join("\n"),
    );
  });

  it("NEGATIVE CASE: a cast to double keeps true division", () => {
    expect(out(`double avg(int sum, int n) { return (double)sum / n; }`)).toBe(
      ["function avg(sum: number, n: number): number {", "  return sum / n;", "}"].join("\n"),
    );
  });

  it("`/=` on ints expands, on a double it does not", () => {
    expect(out(`int main() { int n = 10; n /= 3; double x = 1.0; x /= 3; }`)).toBe(
      ["let n: number = 10;", "n = Math.trunc(n / 3);", "let x: number = 1.0;", "x /= 3;"].join("\n"),
    );
  });

  it("if / else if / else", () => {
    const c = `int main() {
  int n = 5;
  if (n < 0) { puts("neg"); } else if (n == 0) { puts("zero"); } else { puts("pos"); }
  return 0;
}`;
    expect(out(c)).toBe(
      [
        "let n: number = 5;",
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

  it("a counting for", () => {
    const c = `int main() {
  int total = 0;
  for (int i = 1; i <= 5; i++) { total = total + i; }
  printf("sum = %d\\n", total);
  return 0;
}`;
    expect(out(c)).toBe(
      [
        "let total: number = 0;",
        "for (let i: number = 1; i <= 5; i++) {",
        "  total = total + i;",
        "}",
        "console.log(`sum = ${total}`);",
      ].join("\n"),
    );
  });

  it("a while loop", () => {
    const c = `int factorial(int n) {
  int result = 1;
  while (n > 1) { result = result * n; n--; }
  return result;
}`;
    expect(out(c)).toBe(
      [
        "function factorial(n: number): number {",
        "  let result: number = 1;",
        "  while (n > 1) {",
        "    result = result * n;",
        "    n -= 1;",
        "  }",
        "  return result;",
        "}",
      ].join("\n"),
    );
  });

  it("do/while keeps its condition", () => {
    expect(out(`int main() { int i = 0; do { puts("x"); i++; } while (i < 3); }`)).toBe(
      ["let i: number = 0;", "do {", '  console.log("x");', "  i += 1;", "} while (i < 3);"].join("\n"),
    );
  });

  it("the ternary", () => {
    expect(out(`int main() { int a = 1; int b = 2; int m = a > b ? a : b; }`)).toBe(
      ["let a: number = 1;", "let b: number = 2;", "let m: number = a > b ? a : b;"].join("\n"),
    );
  });

  it("printf with and without arguments", () => {
    expect(out(`int main() { printf("done\\n"); }`)).toBe('console.log("done");');
    expect(out(`int main() { int n = 3; printf("x=%d y=%d\\n", n, n); }`)).toBe(
      ["let n: number = 3;", "console.log(`x=${n} y=${n}`);"].join("\n"),
    );
  });

  it("parentheses are re-derived", () => {
    const c = `int main() { int a = 1; int b = 2; int c = 3; int r = (a + b) % c; }`;
    expect(out(c)).toContain("let r: number = (a + b) % c;");
  });

  it("scanf is marked, not faked", () => {
    const c = `int main() { int n; scanf("%d", &n); return 0; }`;
    expect(out(c)).toContain('// TODO(polyglot): scanf("%d", n)');
    expect(diags(c)).toContain(
      "JavaScript backend: scanf has no equivalent — reading n is left as a TODO.",
    );
  });

  it("an empty module is a comment", () => {
    expect(convert("").code).toBe("// (nothing to translate)\n");
  });
});
