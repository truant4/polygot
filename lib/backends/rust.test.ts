import { describe, it, expect } from "vitest";
import { compose } from "../core/pipeline";
import { cFrontend } from "../frontends/c";
import { rustBackend } from "./rust";

const convert = compose(cFrontend, rustBackend);
const out = (c: string) => convert(c).code.trim();
const diags = (c: string) => convert(c).diagnostics.map((d) => d.message);

describe("rust backend: structure", () => {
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

  it("main becomes fn main() and its `return 0` is dropped", () => {
    expect(out(`int main() { int x = 5; return 0; }`)).toBe(
      ["fn main() {", "    let x: i32 = 5;", "}"].join("\n"),
    );
  });

  it("a function with a return gets a signature and a tail expression", () => {
    expect(out(`int add(int a, int b) { return a + b; }`)).toBe(
      ["fn add(a: i32, b: i32) -> i32 {", "    a + b", "}"].join("\n"),
    );
  });

  it("a void function has no arrow", () => {
    expect(out(`void greet(int n) { puts("hi"); }`)).toBe(
      ['fn greet(n: i32) {', '    println!("hi");', "}"].join("\n"),
    );
  });

  it("types come from the IR, not from inference", () => {
    expect(out(`int main() { int i; double d; float f; char c; bool b; }`)).toBe(
      [
        "fn main() {",
        "    let i: i32 = 0;",
        "    let d: f64 = 0.0;",
        "    let f: f32 = 0.0;",
        "    let c: u8 = 0;",
        "    let b: bool = false;",
        "}",
      ].join("\n"),
    );
  });
});

describe("rust backend: mutability", () => {
  it("a reassigned binding gets `let mut`, an untouched one does not", () => {
    expect(out(`int main() { int total = 0; int limit = 10; total += limit; }`)).toBe(
      [
        "fn main() {",
        "    let mut total: i32 = 0;",
        "    let limit: i32 = 10;",
        "    total += limit;",
        "}",
      ].join("\n"),
    );
  });

  it("a reassigned parameter becomes `mut n: i32`", () => {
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
        "fn factorial(mut n: i32) -> i32 {",
        "    let mut result: i32 = 1;",
        "    while n > 1 {",
        "        result = result * n;",
        "        n -= 1;",
        "    }",
        "    result",
        "}",
      ].join("\n"),
    );
  });

  it("writing through an index makes the array itself mut", () => {
    const c = `int main() { int a[3]; int b[3]; a[0] = 1; int x = b[0]; }`;
    expect(out(c)).toBe(
      [
        "fn main() {",
        "    let mut a: [i32; 3] = [0; 3];",
        "    let b: [i32; 3] = [0; 3];",
        "    a[0] = 1;",
        "    let x: i32 = b[0];",
        "}",
      ].join("\n"),
    );
  });

  it("a scanf target counts as a write", () => {
    const c = `int main() { int n; scanf("%d", &n); }`;
    expect(out(c)).toBe(
      [
        "fn main() {",
        "    let mut n: i32 = 0;",
        "    let mut input_line = String::new();",
        "    std::io::stdin().read_line(&mut input_line).unwrap();",
        "    n = input_line.trim().parse().unwrap();",
        "}",
      ].join("\n"),
    );
  });
});

describe("rust backend: control flow", () => {
  it("if / else if / else", () => {
    const c = `int main() {
    int x = 5;
    if (x > 10) { puts("big"); }
    else if (x > 3) { puts("mid"); }
    else { puts("small"); }
}`;
    expect(out(c)).toBe(
      [
        "fn main() {",
        "    let x: i32 = 5;",
        "    if x > 10 {",
        '        println!("big");',
        "    } else if x > 3 {",
        '        println!("mid");',
        "    } else {",
        '        println!("small");',
        "    }",
        "}",
      ].join("\n"),
    );
  });

  it("a counting for becomes a range", () => {
    const c = `int main() { int t = 0; for (int i = 0; i < 10; i++) { t += i; } }`;
    expect(out(c)).toBe(
      [
        "fn main() {",
        "    let mut t: i32 = 0;",
        "    for i in 0..10 {",
        "        t += i;",
        "    }",
        "}",
      ].join("\n"),
    );
  });

  it("an inclusive bound keeps the `=`, and a step becomes step_by", () => {
    const c = `int main() { for (int i = 0; i <= 10; i += 2) { puts("x"); } }`;
    expect(out(c)).toBe(
      ["fn main() {", "    for i in (0..=10).step_by(2) {", '        println!("x");', "    }", "}"].join("\n"),
    );
  });

  it("a descending loop counts up and reverses, because Rust ranges only ascend", () => {
    const c = `int main() { for (int i = 9; i >= 0; i--) { puts("x"); } }`;
    expect(out(c)).toBe(
      ["fn main() {", "    for i in (0..=9).rev() {", '        println!("x");', "    }", "}"].join("\n"),
    );
  });

  it("a while loop keeps its condition", () => {
    const c = `int main() { int n = 10; while (n > 0) { n -= 1; } }`;
    expect(out(c)).toBe(
      ["fn main() {", "    let mut n: i32 = 10;", "    while n > 0 {", "        n -= 1;", "    }", "}"].join("\n"),
    );
  });

  it("do/while becomes loop with a trailing guard, condition intact", () => {
    const c = `int main() { int i = 0; do { i++; } while (i < 5); }`;
    expect(out(c)).toBe(
      [
        "fn main() {",
        "    let mut i: i32 = 0;",
        "    loop {",
        "        i += 1;",
        "        if !(i < 5) {",
        "            break;",
        "        }",
        "    }",
        "}",
      ].join("\n"),
    );
  });

  it("a non-range for desugars to a while with the update last", () => {
    const c = `int main() { int i = 1; for (; i < 100; i = i * 2) { puts("x"); } }`;
    expect(out(c)).toBe(
      [
        "fn main() {",
        "    let mut i: i32 = 1;",
        "    while i < 100 {",
        '        println!("x");',
        "        i = i * 2;",
        "    }",
        "}",
      ].join("\n"),
    );
  });

  it("warns when `continue` would skip a desugared update", () => {
    const c = `int main() { int i = 0; for (; i < 10; i = i * 2) { continue; } }`;
    expect(diags(c)).toContain(
      "Rust backend: `continue` in this for-loop skips the update — the loop may not terminate.",
    );
  });

  it("break and continue carry their semicolons", () => {
    const c = `int main() { while (1) { if (1) { break; } continue; } }`;
    expect(out(c)).toContain("break;");
    expect(out(c)).toContain("continue;");
  });
});

describe("rust backend: conditions are bool", () => {
  it("`while (n)` becomes `while n != 0`", () => {
    expect(out(`int main() { int n = 3; while (n) { n -= 1; } }`)).toContain("while n != 0 {");
  });

  it("`!n` on an integer becomes `n == 0`, not Rust's bitwise not", () => {
    expect(out(`int main() { int n = 0; if (!n) { puts("z"); } }`)).toContain("if n == 0 {");
  });

  it("`!ok` on a bool stays `!ok`", () => {
    expect(out(`int main() { bool ok = true; if (!ok) { puts("z"); } }`)).toContain("if !ok {");
  });

  it("C's `~n` becomes Rust's `!n`", () => {
    expect(out(`int main() { int n = 1; int m = ~n; }`)).toContain("let m: i32 = !n;");
  });
});

describe("rust backend: expressions", () => {
  it("integer division is left alone — Rust's `/` already truncates", () => {
    expect(out(`int main() { int a = 7; int b = 2; int c = a / b; }`)).toContain("let c: i32 = a / b;");
  });

  it("a float division promotes the integer literal, as C did implicitly", () => {
    expect(out(`int main() { double d = 7.0 / 2; }`)).toContain("let d: f64 = 7.0 / 2.0;");
  });

  it("a narrowing assignment gets the cast C performed silently", () => {
    expect(out(`int main() { double d = 3.9; int i = d; }`)).toContain("let i: i32 = d as i32;");
  });

  it("the ternary becomes an if-expression", () => {
    expect(out(`int max(int a, int b) { return a > b ? a : b; }`)).toBe(
      ["fn max(a: i32, b: i32) -> i32 {", "    if a > b { a } else { b }", "}"].join("\n"),
    );
  });

  it("an if-expression inside another expression is parenthesised", () => {
    expect(out(`int main() { int a = 1; int b = 2; int c = 1 + (a > b ? a : b); }`)).toContain(
      "let c: i32 = 1 + (if a > b { a } else { b });",
    );
  });

  it("parentheses are re-derived from RUST's table, where `&` binds tighter than `==`", () => {
    // C reads `a & b == c` as `a & (b == c)`; Rust would read it as `(a & b) == c`.
    expect(out(`int main() { int a = 1; int b = 2; int c = 3; int r = a & b == c; }`)).toContain(
      "let r: i32 = a & (b == c) as i32;",
    );
  });

  it("an explicit cast becomes `as`", () => {
    expect(out(`int main() { double d = 3.9; int i = (int)d; }`)).toContain("let i: i32 = d as i32;");
  });

  it("a non-literal index is cast to usize", () => {
    const c = `int main() { int a[4]; int i = 1; a[i] = a[i + 1]; a[2] = 0; }`;
    const code = out(c);
    expect(code).toContain("a[i as usize] = a[(i + 1) as usize];");
    expect(code).toContain("a[2] = 0;");
  });
});

describe("rust backend: arrays", () => {
  it("a constant size is a fixed array, a runtime size is a Vec", () => {
    const c = `int main() { int n = 8; int fixed[5]; int grown[n]; fixed[0] = 1; grown[0] = 1; }`;
    const code = out(c);
    expect(code).toContain("let mut fixed: [i32; 5] = [0; 5];");
    expect(code).toContain("let mut grown: Vec<i32> = vec![0; n as usize];");
  });

  it("a C name that is a Rust keyword becomes a raw identifier", () => {
    // `match` and `type` are perfectly good C identifiers and reserved here.
    const c = `int main() { int match = 1; int type = 2; match += type; }`;
    const code = out(c);
    expect(code).toContain("let mut r#match: i32 = 1;");
    expect(code).toContain("r#match += r#type;");
  });
});

describe("rust backend: printf", () => {
  it("printf with arguments becomes println! with placeholders", () => {
    const c = `int main() { int n = 3; printf("%d items\\n", n); }`;
    expect(out(c)).toContain('println!("{} items", n);');
  });

  it("printf without arguments keeps the text", () => {
    expect(out(`int main() { printf("hello world\\n"); }`)).toContain('println!("hello world");');
  });

  it("a precision spec survives as Rust's own", () => {
    const c = `int main() { double r = 1.5; printf("%.2f\\n", r); }`;
    expect(out(c)).toContain('println!("{:.2}", r);');
  });

  it("width and left-align translate to Rust's format spec", () => {
    const c = `int main() { int n = 3; printf("[%-4d][%04d]\\n", n, n); }`;
    expect(out(c)).toContain('println!("[{:<4}][{:04}]", n, n);');
  });

  it("no trailing newline means print!, and that is worth saying out loud", () => {
    const c = `int main() { printf("x = %d", 1); }`;
    expect(out(c)).toContain('print!("x = {}", 1);');
    expect(diags(c)).toContain(
      "Rust backend: `print!` does not flush stdout; C's `printf` is line-buffered on a terminal.",
    );
  });

  it("%% is a literal percent and braces are escaped", () => {
    const c = `int main() { printf("100%% {ok}\\n"); }`;
    expect(out(c)).toContain('println!("100% {{ok}}");');
  });

  it("%c prints a character, even though C's char is a u8 here", () => {
    const c = `int main() { char ch = 'a'; printf("%c\\n", ch); }`;
    const code = out(c);
    expect(code).toContain("let ch: u8 = b'a';");
    expect(code).toContain('println!("{}", ch as char);');
  });

  it("puts becomes println!", () => {
    expect(out(`int main() { puts("yes"); }`)).toContain('println!("yes");');
  });
});

describe("rust backend: globals and diagnostics", () => {
  it("a global becomes a SCREAMING_SNAKE static and uses are renamed", () => {
    const c = `int itemCount = 2;
int bump(void) { return itemCount + 1; }`;
    expect(out(c)).toBe(
      [
        "static ITEM_COUNT: i32 = 2;",
        "",
        "fn bump() -> i32 {",
        "    ITEM_COUNT + 1",
        "}",
      ].join("\n"),
    );
  });

  it("a written global is reported rather than silently made unsafe", () => {
    const c = `int counter = 0;
int main() { counter = 1; }`;
    expect(diags(c).join(" ")).toContain("`static mut`");
  });

  it("malloc is dropped with a diagnostic", () => {
    const c = `int main() { int x = malloc(4); }`;
    expect(diags(c).join(" ")).toContain("'malloc' dropped");
  });

  it("an unmodeled statement is left as a visible TODO", () => {
    const c = `int main() { int f(int); }`;
    expect(out(c)).toContain("// TODO:");
  });
});
