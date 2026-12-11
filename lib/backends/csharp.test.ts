import { describe, it, expect } from "vitest";
import { compose } from "../core/pipeline";
import { cFrontend } from "../frontends/c";
import { csharpBackend } from "./csharp";

const convert = compose(cFrontend, csharpBackend);
const out = (c: string) => convert(c).code.trim();
const diags = (c: string) => convert(c).diagnostics.map((d) => d.message);

/**
 * The statements C# ends up with inside `Main`, dedented, so a test about one
 * construct is not also a test of the class wrapper. The wrapper has its own
 * test below.
 */
const inMain = (body: string): string => {
  const lines = out(`int main() {\n${body}\n}`).split("\n");
  const open = lines.indexOf("    {");
  const close = lines.lastIndexOf("    }");
  return lines
    .slice(open + 1, close)
    .map((l) => l.replace(/^ {8}/, ""))
    .join("\n");
};

describe("C# backend: the synthesised container", () => {
  it("puts every function in a class and renames main to Main", () => {
    const c = `int factorial(int n) {
    int result = 1;
    while (n > 1) {
        result = result * n;
        n--;
    }
    return result;
}
int main() {
    printf("%d\\n", factorial(5));
    return 0;
}`;
    expect(out(c)).toBe(
      [
        "using System;",
        "",
        "class Program",
        "{",
        "    static int Factorial(int n)",
        "    {",
        "        int result = 1;",
        "        while (n > 1)",
        "        {",
        "            result = result * n;",
        "            n -= 1;",
        "        }",
        "        return result;",
        "    }",
        "",
        "    static void Main()",
        "    {",
        "        Console.WriteLine(Factorial(5));",
        "    }",
        "}",
      ].join("\n"),
    );
  });

  it("gives a function with a return a real signature and PascalCases its name", () => {
    expect(out(`int max_of(int a, int b) { return a > b ? a : b; }`)).toBe(
      [
        "using System;",
        "",
        "class Program",
        "{",
        "    static int MaxOf(int a, int b)",
        "    {",
        "        return a > b ? a : b;",
        "    }",
        "}",
      ].join("\n"),
    );
  });

  it("turns globals into static fields, ahead of the methods", () => {
    const c = `int counter = 0;
void bump(void) { counter = counter + 1; }
int main() { bump(); return 0; }`;
    expect(out(c)).toBe(
      [
        "using System;",
        "",
        "class Program",
        "{",
        "    static int counter = 0;",
        "",
        "    static void Bump()",
        "    {",
        "        counter = counter + 1;",
        "    }",
        "",
        "    static void Main()",
        "    {",
        "        Bump();",
        "    }",
        "}",
      ].join("\n"),
    );
  });

  it("drops main's trailing `return 0` but keeps a real exit status", () => {
    expect(inMain(`if (1) { return 2; }\nreturn 0;`)).toBe(
      ["if (1 != 0)", "{", "    Environment.Exit(2);", "}"].join("\n"),
    );
  });

  it("emits a comment for an empty module", () => {
    expect(out(``)).toBe("// (nothing to translate)");
  });
});

describe("C# backend: control flow", () => {
  it("if / else if / else", () => {
    const c = `int x = 3;
if (x > 5) { puts("big"); } else if (x > 1) { puts("mid"); } else { puts("small"); }`;
    expect(inMain(c)).toBe(
      [
        "int x = 3;",
        "if (x > 5)",
        "{",
        '    Console.WriteLine("big");',
        "}",
        "else if (x > 1)",
        "{",
        '    Console.WriteLine("mid");',
        "}",
        "else",
        "{",
        '    Console.WriteLine("small");',
        "}",
      ].join("\n"),
    );
  });

  it("a counting for keeps C's for, in all four directions", () => {
    const c = `int t = 0;
for (int i = 0; i < 10; i++) { t += i; }
for (int i = 1; i <= 10; i++) { t += i; }
for (int i = 10; i > 0; i--) { t += i; }
for (int i = 0; i < 10; i += 3) { t += i; }`;
    expect(inMain(c)).toBe(
      [
        "int t = 0;",
        "for (int i = 0; i < 10; i++)",
        "{",
        "    t += i;",
        "}",
        "for (int i = 1; i <= 10; i++)",
        "{",
        "    t += i;",
        "}",
        "for (int i = 10; i > 0; i--)",
        "{",
        "    t += i;",
        "}",
        "for (int i = 0; i < 10; i += 3)",
        "{",
        "    t += i;",
        "}",
      ].join("\n"),
    );
  });

  it("does not redeclare a loop variable that already exists", () => {
    // C# rejects the shadowing (CS0136) and C expects `i` to outlive the loop.
    const c = `int i = 0;
for (i = 0; i < 5; i++) { puts("x"); }`;
    expect(inMain(c)).toBe(
      ["int i = 0;", "for (i = 0; i < 5; i++)", "{", '    Console.WriteLine("x");', "}"].join("\n"),
    );
  });

  it("while", () => {
    expect(inMain(`int j = 10;\nwhile (j > 0) { j -= 2; }`)).toBe(
      ["int j = 10;", "while (j > 0)", "{", "    j -= 2;", "}"].join("\n"),
    );
  });

  it("do/while keeps the condition where C put it", () => {
    expect(inMain(`int j = 0;\ndo { j++; } while (j < 5);`)).toBe(
      ["int j = 0;", "do", "{", "    j += 1;", "} while (j < 5);"].join("\n"),
    );
  });

  it("a for that is not a clean range stays a three-clause for", () => {
    const c = `int i = 0;
int n = 1;
for (i = 0; i < 10; n = n + n) { i++; }`;
    expect(inMain(c)).toBe(
      [
        "int i = 0;",
        "int n = 1;",
        "for (i = 0; i < 10; n = n + n)",
        "{",
        "    i += 1;",
        "}",
      ].join("\n"),
    );
  });

  it("break and continue pass straight through", () => {
    const c = `for (int i = 0; i < 10; i++) {
    if (i == 3) { continue; }
    if (i == 7) { break; }
}`;
    expect(inMain(c)).toBe(
      [
        "for (int i = 0; i < 10; i++)",
        "{",
        "    if (i == 3)",
        "    {",
        "        continue;",
        "    }",
        "    if (i == 7)",
        "    {",
        "        break;",
        "    }",
        "}",
      ].join("\n"),
    );
  });
});

describe("C# backend: C's truthiness", () => {
  it("writes out the comparison C left implicit", () => {
    // `if (n)` does not compile in C#: there is no int→bool conversion.
    const c = `int n = 1;
if (n) { puts("yes"); }
while (n) { n -= 1; }
int m = !n;
bool b = n;
int t = n ? 1 : 2;`;
    expect(inMain(c)).toBe(
      [
        "int n = 1;",
        "if (n != 0)",
        "{",
        '    Console.WriteLine("yes");',
        "}",
        "while (n != 0)",
        "{",
        "    n -= 1;",
        "}",
        "int m = n == 0 ? 1 : 0;",
        "bool b = n != 0;",
        "int t = n != 0 ? 1 : 2;",
      ].join("\n"),
    );
  });

  it("converts both ways: a comparison in an int slot becomes 1/0", () => {
    expect(inMain(`int n = 1;\nint c = n > 2;`)).toBe(["int n = 1;", "int c = n > 2 ? 1 : 0;"].join("\n"));
  });
});

describe("C# backend: arrays", () => {
  it("declares an array and allocates it, fixed size and computed", () => {
    const c = `int a[5];
int n = 3;
int b[n];
a[0] = 1;
a[1] = a[0] + 2;`;
    expect(inMain(c)).toBe(
      [
        "int[] a = new int[5];",
        "int n = 3;",
        "int[] b = new int[n];",
        "a[0] = 1;",
        "a[1] = a[0] + 2;",
      ].join("\n"),
    );
  });
});

describe("C# backend: I/O intrinsics", () => {
  it("printf with no arguments", () => {
    expect(inMain(`printf("hello\\n");`)).toBe('Console.WriteLine("hello");');
  });

  it("printf with arguments becomes an interpolated string", () => {
    const c = `int n = 4;
printf("%d items\\n", n);
printf("x = %d, y = %d\\n", n, n + 1);`;
    expect(inMain(c)).toBe(
      [
        "int n = 4;",
        'Console.WriteLine($"{n} items");',
        'Console.WriteLine($"x = {n}, y = {n + 1}");',
      ].join("\n"),
    );
  });

  it("a lone conversion is a WriteLine of the value itself", () => {
    expect(inMain(`int n = 4;\nprintf("%d\\n", n);`)).toBe(["int n = 4;", "Console.WriteLine(n);"].join("\n"));
  });

  it("carries the format spec over, and picks Write when there is no newline", () => {
    const c = `double r = 1.5;
int n = 2;
printf("ratio %.2f\\n", r);
printf("%5d|%-5d|\\n", n, n);
printf("no newline");
printf("\\n");
printf("100%% done\\n");`;
    expect(inMain(c)).toBe(
      [
        "double r = 1.5;",
        "int n = 2;",
        'Console.WriteLine($"ratio {r:F2}");',
        'Console.WriteLine($"{n,5}|{n,-5}|");',
        'Console.Write("no newline");',
        "Console.WriteLine();",
        'Console.WriteLine("100% done");',
      ].join("\n"),
    );
  });

  it("splices a literal string argument into the text, and doubles braces", () => {
    // `$"{"x"}"` is a syntax error before C# 11, and `{` is the hole marker.
    const c = `int n = 1;
printf("%s and %d\\n", "x", n);
printf("{%d}\\n", n);`;
    expect(inMain(c)).toBe(
      ["int n = 1;", 'Console.WriteLine($"x and {n}");', 'Console.WriteLine($"{{{n}}}");'].join("\n"),
    );
  });

  it("puts becomes WriteLine", () => {
    expect(inMain(`puts("hi");`)).toBe('Console.WriteLine("hi");');
  });

  it("scanf becomes a parse of a read line", () => {
    const c = `int a;
int b;
scanf("%d", &a);
scanf("%d %d", &a, &b);`;
    expect(inMain(c)).toBe(
      [
        "int a = 0;",
        "int b = 0;",
        "a = int.Parse(Console.ReadLine());",
        "var _fields = Console.ReadLine().Split(' ', StringSplitOptions.RemoveEmptyEntries);",
        "a = int.Parse(_fields[0]);",
        "b = int.Parse(_fields[1]);",
      ].join("\n"),
    );
    expect(diags(`int main() { int a; int b; scanf("%d %d", &a, &b); }`)).toEqual([
      "C# backend: multi-value scanf reads a single whitespace-separated line; C's scanf spans lines.",
    ]);
  });

  it("maps the library calls that have .NET equivalents", () => {
    const c = `int n = 0;
n = strlen("abc");
n = abs(-2);
double d = sqrt(16.0);
d = pow(2.0, 3.0);`;
    expect(inMain(c)).toBe(
      [
        "int n = 0;",
        'n = "abc".Length;',
        "n = Math.Abs(-2);",
        "double d = Math.Sqrt(16.0);",
        "d = Math.Pow(2.0, 3.0);",
      ].join("\n"),
    );
  });
});

describe("C# backend: arithmetic and types", () => {
  it("leaves integer division alone — C# truncates exactly as C does", () => {
    const c = `int a = 7;
int b = 2;
int q = a / b;
double d = a / 2.0;`;
    expect(inMain(c)).toBe(
      ["int a = 7;", "int b = 2;", "int q = a / b;", "double d = a / 2.0;"].join("\n"),
    );
  });

  it("writes down the narrowing C only implied", () => {
    const c = `double d = 2.5;
int t = d / 2;
int i = 2.7;
float f = 1.5;`;
    expect(inMain(c)).toBe(
      ["double d = 2.5;", "int t = (int)(d / 2);", "int i = (int)2.7;", "float f = 1.5f;"].join("\n"),
    );
  });

  it("expands a compound assignment whose narrowing is not implicit", () => {
    // C's `n += 1.5` is `n = (int)(n + 1.5)`; the short form will not compile.
    expect(inMain(`int n = 1;\nn += 1.5;\ndouble d = 2.0;\nd += 1;`)).toBe(
      ["int n = 1;", "n = (int)(n + 1.5);", "double d = 2.0;", "d += 1;"].join("\n"),
    );
  });

  it("casts: truncation is kept, and (bool) means 'nonzero'", () => {
    const c = `double d = 2.7;
int i = (int)d;
char c = (char)65;
bool b = (bool)i;`;
    expect(inMain(c)).toBe(
      ["double d = 2.7;", "int i = (int)d;", "char c = (char)65;", "bool b = i != 0;"].join("\n"),
    );
  });

  it("the ternary, with C's grouping", () => {
    expect(inMain(`int a = 1;\nint b = 2;\nint m = a > b ? a : b;`)).toBe(
      ["int a = 1;", "int b = 2;", "int m = a > b ? a : b;"].join("\n"),
    );
  });
});

describe("C# backend: parenthesisation", () => {
  it("restores only the parentheses the C# table needs", () => {
    const c = `int a = 1;
int b = 2;
int c = 3;
int m = 0;
m = (a + b) * c;
m = a * (b + c);
m = a - (b - c);
m = a - b - c;
m = -a + b;
m = a - -b;`;
    expect(inMain(c)).toBe(
      [
        "int a = 1;",
        "int b = 2;",
        "int c = 3;",
        "int m = 0;",
        "m = (a + b) * c;",
        "m = a * (b + c);",
        "m = a - (b - c);",
        "m = a - b - c;",
        "m = -a + b;",
        "m = a - -b;",
      ].join("\n"),
    );
  });

  it("keeps C's grouping of & against == , which C# shares", () => {
    // `a & b == c` is `a & (b == c)` in both languages, so nothing moves.
    expect(inMain(`int a = 1;\nint b = 2;\nint c = 3;\nint p = a & b == c;`)).toBe(
      ["int a = 1;", "int b = 2;", "int c = 3;", "int p = a & b == c;"].join("\n"),
    );
  });
});

describe("C# backend: diagnostics", () => {
  it("warns about dropped memory management instead of emitting a hole", () => {
    expect(inMain(`int *p = malloc(10);\nfree(p);`)).toBe(
      ["int p = 0;", "// free(p) — the CLR manages memory"].join("\n"),
    );
    expect(diags(`int main() { int *p = malloc(10); free(p); }`)).toEqual([
      "C# backend: 'malloc' dropped — the CLR manages memory.",
      "C# backend: 'free' dropped — the CLR manages memory.",
    ]);
  });

  it("warns about a call with no .NET mapping but keeps it", () => {
    expect(inMain(`do_the_thing(1, 2);`)).toBe("do_the_thing(1, 2);");
    expect(diags(`int main() { do_the_thing(1, 2); }`)).toEqual([
      "C# backend: 'do_the_thing' has no mapping in the .NET library; emitted as-is.",
    ]);
  });

  it("warns that main's parameters were dropped", () => {
    expect(diags(`int main(int argc, char *argv[]) { return 0; }`)).toEqual([
      "C# backend: main's parameters dropped — use `static void Main(string[] args)` if you need argv.",
    ]);
  });

  it("escapes a name that collides with a C# keyword", () => {
    expect(inMain(`int string = 1;\nint lock = string + 1;`)).toBe(
      ["int @string = 1;", "int @lock = @string + 1;"].join("\n"),
    );
  });
});
