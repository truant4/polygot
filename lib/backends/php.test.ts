import { describe, it, expect } from "vitest";
import { compose } from "../core/pipeline";
import { cFrontend } from "../frontends/c";
import { phpBackend } from "./php";

const convert = compose(cFrontend, phpBackend);
/** Drops the `<?php` preamble so each assertion is about the code itself. */
const out = (c: string) => convert(c).code.replace(/^<\?php\n+/, "").trim();
const diags = (c: string) => convert(c).diagnostics.map((d) => d.message);

describe("php backend: the file itself", () => {
  it("opens with <?php and never closes the tag", () => {
    const code = convert(`int main() { puts("hi"); }`).code;
    expect(code).toBe('<?php\n\necho "hi\\n";\n');
    expect(code).not.toContain("?>");
  });

  it("an empty module still needs the opening tag to be PHP at all", () => {
    expect(convert("").code).toBe("<?php\n// (nothing to translate)\n");
  });
});

describe("php backend: structure", () => {
  it("a function with a return, with sigils and type declarations", () => {
    expect(out(`int add(int a, int b) { return a + b; }`)).toBe(
      ["function add(int $a, int $b): int {", "    return $a + $b;", "}"].join("\n"),
    );
  });

  it("main is bare top-level code and its trailing `return 0` disappears", () => {
    expect(out(`int main() { int x = 5; return 0; }`)).toBe("$x = 5;");
  });

  it("if / else if / else uses PHP's one-word elseif", () => {
    const c = `int main() {
  int n = 5;
  if (n < 0) { puts("neg"); } else if (n == 0) { puts("zero"); } else { puts("pos"); }
  return 0;
}`;
    expect(out(c)).toBe(
      [
        "$n = 5;",
        "if ($n < 0) {",
        '    echo "neg\\n";',
        "} elseif ($n == 0) {",
        '    echo "zero\\n";',
        "} else {",
        '    echo "pos\\n";',
        "}",
      ].join("\n"),
    );
  });

  it("a counting for, with `<=` for an inclusive bound", () => {
    const c = `int main() {
  int total = 0;
  for (int i = 1; i <= 5; i++) { total = total + i; }
  printf("sum = %d\\n", total);
  return 0;
}`;
    expect(out(c)).toBe(
      [
        "$total = 0;",
        "for ($i = 1; $i <= 5; $i++) {",
        "    $total = $total + $i;",
        "}",
        'printf("sum = %d\\n", $total);',
      ].join("\n"),
    );
  });

  it("a descending for keeps its step", () => {
    expect(out(`int main() { for (int i = 10; i > 0; i -= 2) { puts("x"); } }`)).toBe(
      ["for ($i = 10; $i > 0; $i -= 2) {", '    echo "x\\n";', "}"].join("\n"),
    );
  });

  it("a for that isn't a clean range stays a real for-header", () => {
    expect(out(`int main() { int i; for (i = 0; i < 3; i = i * 2 + 1) { puts("x"); } }`)).toBe(
      ["$i = 0;", "for ($i = 0; $i < 3; $i = $i * 2 + 1) {", '    echo "x\\n";', "}"].join("\n"),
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
        "function factorial(int $n): int {",
        "    $result = 1;",
        "    while ($n > 1) {",
        "        $result = $result * $n;",
        "        $n -= 1;",
        "    }",
        "    return $result;",
        "}",
      ].join("\n"),
    );
  });

  it("do/while survives as a do/while — the condition is not dropped", () => {
    expect(out(`int main() { int i = 0; do { puts("x"); i++; } while (i < 3); }`)).toBe(
      ["$i = 0;", "do {", '    echo "x\\n";', "    $i += 1;", "} while ($i < 3);"].join("\n"),
    );
  });

  it("an empty block is an empty block", () => {
    expect(out(`int main() { while (1) {} }`)).toBe("while (1) {\n}");
  });

  it("break and continue pass straight through", () => {
    const c = `int main() { for (int i = 0; i < 5; i++) { if (i == 2) { continue; } break; } }`;
    expect(out(c)).toBe(
      [
        "for ($i = 0; $i < 5; $i++) {",
        "    if ($i == 2) {",
        "        continue;",
        "    }",
        "    break;",
        "}",
      ].join("\n"),
    );
  });

  it("every C scalar type reaches the declarations", () => {
    const c = `double half(int n) { return n / 2.0; }
char grade(int s) { return 'A'; }
bool ok(int n) { return true; }
void noop() { }`;
    expect(out(c)).toBe(
      [
        "function half(int $n): float {",
        "    return $n / 2.0;",
        "}",
        "",
        "function grade(int $s): string {",
        '    return "A";',
        "}",
        "",
        "function ok(int $n): bool {",
        "    return true;",
        "}",
        "",
        "function noop(): void {",
        "}",
      ].join("\n"),
    );
  });
});

describe("php backend: sigils and scope", () => {
  it("the index inside a subscript is a variable too", () => {
    const c = `int main() {
  int a[5];
  for (int i = 0; i < 5; i++) { a[i] = i * i; }
  printf("%d\\n", a[2]);
  return 0;
}`;
    expect(out(c)).toBe(
      [
        "$a = array_fill(0, 5, 0);",
        "for ($i = 0; $i < 5; $i++) {",
        "    $a[$i] = $i * $i;",
        "}",
        'printf("%d\\n", $a[2]);',
      ].join("\n"),
    );
  });

  it("an array of char fills with a string, not a zero", () => {
    expect(out(`int main() { char c[4]; }`)).toBe('$c = array_fill(0, 4, "");');
  });

  it("a float declaration defaults to 0.0, because PHP keeps int and float apart", () => {
    expect(out(`int main() { int n; double d; bool b; }`)).toBe(
      ["$n = 0;", "$d = 0.0;", "$b = false;"].join("\n"),
    );
  });

  it("A FUNCTION MUST IMPORT A GLOBAL BY NAME — PHP does not inherit file scope", () => {
    const c = `int counter = 0;
void bump() { counter = counter + 1; }
int main() { bump(); printf("%d\\n", counter); return 0; }`;
    expect(out(c)).toBe(
      [
        "$counter = 0;",
        "",
        "function bump(): void {",
        "    global $counter;",
        "    $counter = $counter + 1;",
        "}",
        "",
        "bump();",
        'printf("%d\\n", $counter);',
      ].join("\n"),
    );
  });

  it("a local that shadows a global is NOT imported", () => {
    const c = `int counter = 0;
void reset() { int counter = 0; counter = counter + 1; }`;
    expect(out(c)).not.toContain("global");
  });

  it("a function that never touches a global gets no `global` line", () => {
    const c = `int counter = 0;
int twice(int n) { return n * 2; }`;
    expect(out(c)).toBe(
      ["$counter = 0;", "", "function twice(int $n): int {", "    return $n * 2;", "}"].join("\n"),
    );
  });

  it("postfix ++ inside an index is kept — PHP has the operator C does", () => {
    expect(out(`int main() { int i = 0; int a[3]; a[i++] = 1; }`)).toBe(
      ["$i = 0;", "$a = array_fill(0, 3, 0);", "$a[$i++] = 1;"].join("\n"),
    );
  });
});

describe("php backend: integer division", () => {
  // PHP's `/` always yields a float, so this is the same hazard JavaScript
  // has, with a different cure.
  it("two int operands become intdiv", () => {
    expect(out(`int main() { int a = 7; int b = 2; int c = a / b; }`)).toBe(
      ["$a = 7;", "$b = 2;", "$c = intdiv($a, $b);"].join("\n"),
    );
  });

  it("NEGATIVE CASE: a double operand keeps true division", () => {
    expect(out(`int main() { double d = 3.5; int b = 2; double e = d / b; }`)).toBe(
      ["$d = 3.5;", "$b = 2;", "$e = $d / $b;"].join("\n"),
    );
  });

  it("NEGATIVE CASE: a cast to double keeps true division, with a real PHP cast", () => {
    expect(out(`double avg(int sum, int n) { return (double)sum / n; }`)).toBe(
      ["function avg(int $sum, int $n): float {", "    return (float) $sum / $n;", "}"].join("\n"),
    );
  });

  it("a double LITERAL divisor keeps true division", () => {
    expect(out(`double half(int n) { return n / 2.0; }`)).toContain("return $n / 2.0;");
  });

  it("intdiv nests, because C truncates at every step", () => {
    const c = `int main() { int a = 20; int b = 3; int c = 2; int r = a / b / c; }`;
    expect(out(c)).toContain("$r = intdiv(intdiv($a, $b), $c);");
  });

  it("`/=` on ints expands — PHP has no truncating compound assignment", () => {
    expect(out(`int main() { int n = 10; n /= 3; }`)).toBe(["$n = 10;", "$n = intdiv($n, 3);"].join("\n"));
  });

  it("NEGATIVE CASE: `/=` on a double stays `/=`", () => {
    expect(out(`int main() { double x = 1.0; x /= 3; }`)).toBe(["$x = 1.0;", "$x /= 3;"].join("\n"));
  });

  it("a function's declared return type makes its call site provable", () => {
    const c = `int half(int n) { return n / 2; }
int main() { int r = half(8) / 2; }`;
    expect(out(c)).toContain("$r = intdiv(half(8), 2);");
  });

  it("a cast to int truncates toward zero, as C's does", () => {
    expect(out(`int main() { double d = 3.9; int t = (int)d; bool k = (bool)t; }`)).toBe(
      ["$d = 3.9;", "$t = (int) $d;", "$k = (bool) $t;"].join("\n"),
    );
  });
});

describe("php backend: ternary and parentheses", () => {
  it("the ternary maps straight across", () => {
    expect(out(`int main() { int a = 1; int b = 2; int m = a > b ? a : b; }`)).toBe(
      ["$a = 1;", "$b = 2;", "$m = $a > $b ? $a : $b;"].join("\n"),
    );
  });

  it("A NESTED TERNARY IS PARENTHESISED — PHP 8 made `?:` non-associative", () => {
    // Without the parentheses this is a fatal parse error, not a wrong answer.
    const c = `int main() { int a = 1; int b = 2; int c = 3; int m = a > b ? a : b > c ? b : c; }`;
    expect(out(c)).toContain("$m = $a > $b ? $a : ($b > $c ? $b : $c);");
  });

  it("parentheses are re-derived, not remembered", () => {
    const c = `int main() { int a = 1; int b = 2; int c = 3; int r = (a + b) % c; int s = a + b % c; }`;
    expect(out(c)).toContain("$r = ($a + $b) % $c;");
    expect(out(c)).toContain("$s = $a + $b % $c;");
  });

  it("C's `&` looser than `==` is preserved, because PHP agrees", () => {
    expect(out(`int main() { int a = 1; int b = 2; int c = 3; int q = a & b == c; }`)).toContain(
      "$q = $a & $b == $c;",
    );
  });
});

describe("php backend: printf, echo and fscanf", () => {
  it("printf with no arguments is an echo — there is nothing to format", () => {
    expect(out(`int main() { printf("done\\n"); }`)).toBe('echo "done\\n";');
  });

  it("printf with arguments passes the format straight through", () => {
    expect(out(`int main() { int n = 3; printf("x=%d y=%d\\n", n, n); }`)).toBe(
      ["$n = 3;", 'printf("x=%d y=%d\\n", $n, $n);'].join("\n"),
    );
  });

  it("printf keeps its lack of a trailing newline — unlike console.log, it adds none", () => {
    expect(out(`int main() { int n = 3; printf("at %d", n); }`)).toBe(
      ["$n = 3;", 'printf("at %d", $n);'].join("\n"),
    );
  });

  it("%ld and %i are rewritten — PHP has no length modifiers and no %i", () => {
    const c = `int main() { int n = 1; printf("%ld %i %5.2f\\n", n, n, n); }`;
    expect(out(c)).toContain('printf("%d %d %5.2f\\n", $n, $n, $n);');
  });

  it("a `$` in a literal is escaped — PHP's double quotes interpolate", () => {
    expect(out(`int main() { int n = 5; printf("cost $%d\\n", n); }`)).toBe(
      ["$n = 5;", 'printf("cost \\$%d\\n", $n);'].join("\n"),
    );
    expect(out(`int main() { puts("cost $5"); }`)).toBe('echo "cost \\$5\\n";');
  });

  it("%% collapses to one percent for echo, which formats nothing", () => {
    expect(out(`int main() { printf("100%% sure\\n"); }`)).toBe('echo "100% sure\\n";');
  });

  it("%c stays %c for a char CODE and becomes %s for a char VALUE", () => {
    expect(out(`int main() { int k = 65; printf("[%c]\\n", k); }`)).toContain('printf("[%c]\\n", $k);');
    expect(out(`int main() { char c[4]; printf("%c\\n", c[0]); }`)).toContain('printf("%s\\n", $c[0]);');
  });

  it("puts adds its own newline", () => {
    expect(out(`int main() { puts("hi"); }`)).toBe('echo "hi\\n";');
  });

  it("a char literal uses double quotes, so `'\\n'` stays an escape", () => {
    expect(out(`int main() { char nl = '\\n'; }`)).toBe('$nl = "\\n";');
  });

  it("scanf becomes fscanf(STDIN, …), which really does assign — with a caveat", () => {
    const c = `int main() { int n; scanf("%d", &n); printf("%d\\n", n); return 0; }`;
    expect(out(c)).toBe(["$n = 0;", 'fscanf(STDIN, "%d", $n);', 'printf("%d\\n", $n);'].join("\n"));
    expect(diags(c)).toContain(
      "PHP backend: fscanf(STDIN, …) consumes one line per call; C's scanf reads across newlines, so multi-line input may not line up.",
    );
  });

  it("the C maths and string intrinsics are PHP builtins under the same names", () => {
    const c = `int main() { char *s = "hi"; int n = strlen(s); double x = sqrt(2.0); double y = pow(2.0, 3.0); int z = abs(-4); }`;
    expect(out(c)).toBe(
      [
        '$s = "hi";',
        "$n = strlen($s);",
        "$x = sqrt(2.0);",
        "$y = pow(2.0, 3.0);",
        "$z = abs(-4);",
      ].join("\n"),
    );
  });
});

describe("php backend: what it cannot represent", () => {
  it("an early return in main is KEPT — `return` is legal in PHP's global scope", () => {
    const c = `int main() { int n = 1; if (n < 0) { return 1; } puts("ok"); return 0; }`;
    expect(out(c)).toBe(
      ["$n = 1;", "if ($n < 0) {", "    return;", "}", 'echo "ok\\n";'].join("\n"),
    );
    // What cannot cross is the VALUE: it is not the process exit status.
    expect(diags(c)).toContain(
      "PHP backend: main's return value is dropped — a top-level `return` value is not PHP's exit status. Use exit(n) if the code matters.",
    );
  });

  it("malloc and free are dropped with a warning, and free leaves no dead code", () => {
    const c = `int main() { int *p = malloc(4); free(p); puts("x"); }`;
    expect(out(c)).toBe(["$p = null;", 'echo "x\\n";'].join("\n"));
    expect(diags(c)).toEqual([
      "PHP backend: 'malloc' dropped — PHP manages memory.",
      "PHP backend: 'free' dropped — PHP manages memory.",
    ]);
  });

  it("a parameter with no recoverable C type gets no type declaration, and warns", () => {
    const c = `int mask(unsigned n) { return n; }`;
    expect(out(c)).toBe(["function mask($n): int {", "    return $n;", "}"].join("\n"));
    expect(diags(c)).toContain(
      "PHP backend: parameter '$n' of mask() had no recoverable C type — no type declaration emitted.",
    );
  });

  it("an unrecoverable return type is simply omitted — PHP needs no annotation", () => {
    expect(out(`unsigned int blend(int n) { return n; }`)).toBe(
      ["function blend(int $n) {", "    return $n;", "}"].join("\n"),
    );
  });

  it("a `continue` that would skip a desugared for-update is reported", () => {
    const c = `int main() { int i = 0; for (i = 0; i < 3; printf("%d\\n", i)) { continue; } }`;
    expect(diags(c)).toContain(
      "PHP backend: `continue` in this for-loop skips the update — the loop may not terminate.",
    );
  });

  it("an unmodeled statement is left as a visible TODO", () => {
    expect(out(`int main() { switch (1) { } }`)).toContain("// TODO: switch (1)");
  });
});
