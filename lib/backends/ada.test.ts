import { describe, it, expect } from "vitest";
import { compose } from "../core/pipeline";
import { cFrontend } from "../frontends/c";
import { adaBackend } from "./ada";

const convert = compose(cFrontend, adaBackend);
const out = (c: string) => convert(c).code.trim();
const diags = (c: string) => convert(c).diagnostics.map((d) => d.message);

const frame = (c: string) => out(c).split("\n");

/** Main's declarative part, dedented — this is where hoisting shows up. */
const declsOf = (body: string): string => {
  const lines = frame(`int main() {\n${body}\n}`);
  return lines
    .slice(lines.indexOf("procedure Main is") + 1, lines.indexOf("begin"))
    .map((l) => l.replace(/^ {3}/, ""))
    .join("\n");
};

/** Main's statement part, dedented. */
const inMain = (body: string): string => {
  const lines = frame(`int main() {\n${body}\n}`);
  return lines
    .slice(lines.indexOf("begin") + 1, lines.lastIndexOf("end Main;"))
    .map((l) => l.replace(/^ {3}/, ""))
    .join("\n");
};

describe("Ada backend: hoisting declarations out of the statements", () => {
  it("lifts every declaration to the declarative part and leaves the initializers behind", () => {
    // The case this backend exists for: C declares `sq`, `doubled` and `big`
    // in the middle of the body, and Ada has nowhere to put them but the top.
    const c = `int sum_squares(int n) {
    int sum = 0;
    int extra = 1;
    for (int i = 0; i < n; i++) {
        int sq = i * i;
        sum = sum + sq;
    }
    int doubled = sum + sum;
    if (doubled > 10) {
        int big = doubled;
        sum = big;
    }
    return sum;
}`;
    expect(out(c)).toBe(
      [
        "with Ada.Text_IO; use Ada.Text_IO;",
        "",
        "procedure Main is",
        "   function Sum_Squares (N : Integer) return Integer is",
        "      Sum : Integer := 0;",
        "      Extra : Integer := 1;",
        "      Sq : Integer;",
        "      Doubled : Integer;",
        "      Big : Integer;",
        "   begin",
        "      for I in 0 .. N - 1 loop",
        "         Sq := I * I;",
        "         Sum := Sum + Sq;",
        "      end loop;",
        "      Doubled := Sum + Sum;",
        "      if Doubled > 10 then",
        "         Big := Doubled;",
        "         Sum := Big;",
        "      end if;",
        "      return Sum;",
        "   end Sum_Squares;",
        "begin",
        "   null;",
        "end Main;",
      ].join("\n"),
    );
  });

  it("keeps the initializer up top only for the body's leading declarations", () => {
    // `total = 0` can go up; `step = total + 1` cannot, because by then the
    // declarative part has already finished running.
    expect(declsOf(`int total = 0;\ntotal = total + 5;\nint step = total + 1;`)).toBe(
      ["Total : Integer := 0;", "Step : Integer;"].join("\n"),
    );
    expect(inMain(`int total = 0;\ntotal = total + 5;\nint step = total + 1;`)).toBe(
      ["Total := Total + 5;", "Step := Total + 1;"].join("\n"),
    );
  });

  it("demotes an initializer that calls a function", () => {
    // Main's declarative part is elaborated before the subprogram bodies are,
    // so calling one from an initializer would raise Program_Error.
    const c = `int one(void) { return 1; }
int main() {
    int n = one();
    return 0;
}`;
    const lines = out(c).split("\n");
    expect(lines.slice(lines.indexOf("begin") + 1, lines.lastIndexOf("end Main;"))).toEqual([
      "   N := One;",
    ]);
    expect(declsOf(`int n = 1;`)).toBe("N : Integer := 1;");
  });

  it("does NOT hoist a for-loop variable: the `for` declares its own", () => {
    expect(declsOf(`int t = 0;\nfor (int i = 0; i < 10; i++) { t = t + i; }`)).toBe("T : Integer := 0;");
    expect(inMain(`int t = 0;\nfor (int i = 0; i < 10; i++) { t = t + i; }`)).toBe(
      ["for I in 0 .. 9 loop", "   T := T + I;", "end loop;"].join("\n"),
    );
  });

  it("hoists a loop variable only when the loop cannot be an Ada `for`", () => {
    // Ada's `for` steps by one and its parameter is a constant, so a step of 3
    // has to become a while loop over a variable that does need declaring.
    expect(declsOf(`int t = 0;\nfor (int i = 0; i < 10; i += 3) { t = t + i; }`)).toBe(
      ["T : Integer := 0;", "I : Integer;"].join("\n"),
    );
    expect(inMain(`int t = 0;\nfor (int i = 0; i < 10; i += 3) { t = t + i; }`)).toBe(
      ["I := 0;", "while I < 10 loop", "   T := T + I;", "   I := I + 3;", "end loop;"].join("\n"),
    );
    expect(diags(`int main() { int t = 0; for (int i = 0; i < 10; i += 3) { t = t + i; } }`)).toEqual([
      "Ada backend: this for-loop is not an Ada 'for' (step 3, or the variable is written to); emitted as a while loop.",
    ]);
  });

  it("hoists the loop variable when C declared it outside the loop", () => {
    // C expects `i` to survive the loop, which an Ada loop parameter does not.
    expect(declsOf(`int i = 0;\nfor (i = 0; i < 5; i++) { puts("x"); }`)).toBe("I : Integer := 0;");
    expect(inMain(`int i = 0;\nfor (i = 0; i < 5; i++) { puts("x"); }`)).toBe(
      ["I := 0;", "while I < 5 loop", '   Put_Line ("x");', "   I := I + 1;", "end loop;"].join("\n"),
    );
  });

  it("copies a parameter the body assigns to, because Ada's is a constant", () => {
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
        "with Ada.Text_IO; use Ada.Text_IO;",
        "",
        "procedure Main is",
        "   function Factorial (N_In : Integer) return Integer is",
        "      N : Integer := N_In;",
        "      Result : Integer := 1;",
        "   begin",
        "      while N > 1 loop",
        "         Result := Result * N;",
        "         N := N - 1;",
        "      end loop;",
        "      return Result;",
        "   end Factorial;",
        "begin",
        "   Put_Line (Integer'Image (Factorial (5)));",
        "end Main;",
      ].join("\n"),
    );
  });

  it("leaves a parameter alone when the body only reads it", () => {
    expect(out(`int max_of(int a, int b) { return a > b ? a : b; }`)).toBe(
      [
        "with Ada.Text_IO; use Ada.Text_IO;",
        "",
        "procedure Main is",
        "   function Max_Of (A : Integer; B : Integer) return Integer is",
        "   begin",
        "      return (if A > B then A else B);",
        "   end Max_Of;",
        "begin",
        "   null;",
        "end Main;",
      ].join("\n"),
    );
  });

  it("warns when two C scopes declare the same name", () => {
    const c = `int main() {
    if (1) { int tmp = 1; }
    if (2) { int tmp = 2; }
}`;
    expect(diags(c)).toEqual([
      "Ada backend: two declarations of 'tmp' in one subprogram collapse into one — C's inner scope is gone.",
    ]);
  });
});

describe("Ada backend: control flow", () => {
  it("if / elsif / else", () => {
    const c = `int x = 3;
if (x > 5) { puts("big"); } else if (x > 1) { puts("mid"); } else { puts("small"); }`;
    expect(inMain(c)).toBe(
      [
        "if X > 5 then",
        '   Put_Line ("big");',
        "elsif X > 1 then",
        '   Put_Line ("mid");',
        "else",
        '   Put_Line ("small");',
        "end if;",
      ].join("\n"),
    );
  });

  it("a counting for becomes a range, and a descending one becomes `reverse`", () => {
    const c = `int t = 0;
for (int i = 0; i < 10; i++) { t = t + i; }
for (int i = 1; i <= 10; i++) { t = t + i; }
for (int i = 10; i > 0; i--) { t = t + i; }`;
    expect(inMain(c)).toBe(
      [
        "for I in 0 .. 9 loop",
        "   T := T + I;",
        "end loop;",
        "for I in 1 .. 10 loop",
        "   T := T + I;",
        "end loop;",
        "for I in reverse 1 .. 10 loop",
        "   T := T + I;",
        "end loop;",
      ].join("\n"),
    );
  });

  it("while", () => {
    expect(inMain(`int j = 10;\nwhile (j > 0) { j = j - 2; }`)).toBe(
      ["while J > 0 loop", "   J := J - 2;", "end loop;"].join("\n"),
    );
  });

  it("do/while keeps the condition, at the bottom of a bare loop", () => {
    expect(inMain(`int j = 0;\ndo { j = j + 1; } while (j < 5);`)).toBe(
      ["loop", "   J := J + 1;", "   exit when not (J < 5);", "end loop;"].join("\n"),
    );
  });

  it("a for that is not a clean range becomes a while with the update at the end", () => {
    const c = `int i = 0;
int n = 1;
for (i = 0; i < 10; n = n + n) { i++; }`;
    expect(inMain(c)).toBe(
      ["I := 0;", "while I < 10 loop", "   I := I + 1;", "   N := N + N;", "end loop;"].join("\n"),
    );
  });

  it("break is `exit`, and continue needs a label because Ada has none", () => {
    const c = `for (int i = 0; i < 10; i++) {
    if (i == 3) { continue; }
    if (i == 7) { break; }
    puts("x");
}`;
    expect(inMain(c)).toBe(
      [
        "for I in 0 .. 9 loop",
        "   if I = 3 then",
        "      goto Continue_1;",
        "   end if;",
        "   if I = 7 then",
        "      exit;",
        "   end if;",
        '   Put_Line ("x");',
        "   <<Continue_1>> null;",
        "end loop;",
      ].join("\n"),
    );
  });

  it("an empty body is `null;`, which Ada requires", () => {
    expect(inMain(`while (1) { }`)).toBe(["while 1 /= 0 loop", "   null;", "end loop;"].join("\n"));
  });
});

describe("Ada backend: C's truthiness", () => {
  it("compares against zero, since Ada conditions are Boolean only", () => {
    const c = `int n = 1;
if (n) { puts("y"); }
while (n) { n = n - 1; }
bool b = n;
int z = !n;
bool c = !(n == 2);`;
    expect(declsOf(c)).toBe(
      [
        "N : Integer := 1;",
        "B : Boolean;",
        "Z : Integer;",
        "C : Boolean;",
      ].join("\n"),
    );
    expect(inMain(c)).toBe(
      [
        "if N /= 0 then",
        '   Put_Line ("y");',
        "end if;",
        "while N /= 0 loop",
        "   N := N - 1;",
        "end loop;",
        "B := N /= 0;",
        "Z := (if N = 0 then 1 else 0);",
        "C := not (N = 2);",
      ].join("\n"),
    );
  });
});

describe("Ada backend: arrays", () => {
  it("declares an anonymous 0-based array, so indexing is unchanged", () => {
    const c = `int a[5];
a[0] = 1;
a[1] = a[0] + 2;`;
    expect(declsOf(c)).toBe("A : array (0 .. 4) of Integer;");
    expect(inMain(c)).toBe(["A (0) := 1;", "A (1) := A (0) + 2;"].join("\n"));
  });

  it("takes a computed bound from the declaration", () => {
    expect(declsOf(`int n = 3;\nint b[n];`)).toBe(
      ["N : Integer := 3;", "B : array (0 .. N - 1) of Integer;"].join("\n"),
    );
  });
});

describe("Ada backend: printing", () => {
  it("printf with no arguments", () => {
    expect(inMain(`printf("hello\\n");`)).toBe('Put_Line ("hello");');
    expect(inMain(`printf("no newline");`)).toBe('Put ("no newline");');
    expect(inMain(`printf("\\n");`)).toBe("New_Line;");
    expect(inMain(`puts("hi");`)).toBe('Put_Line ("hi");');
  });

  it("printf with arguments concatenates 'Image", () => {
    const c = `int n = 4;
printf("x = %d, y = %d\\n", n, n + 1);
printf("%d\\n", n);`;
    expect(inMain(c)).toBe(
      [
        `Put_Line ("x =" & Integer'Image (N) & ", y =" & Integer'Image (N + 1));`,
        "Put_Line (Integer'Image (N));",
      ].join("\n"),
    );
  });

  it("absorbs the space the format already had, since 'Image adds one", () => {
    expect(inMain(`int n = 4;\nprintf("Sum = %d\\n", n);`)).toBe('Put_Line ("Sum =" & Integer\'Image (N));');
    // …and says so when there is no space to absorb.
    expect(diags(`int main() { int n = 4; printf("%d items\\n", n); }`)).toEqual([
      "Ada backend: 'Image prints a leading space before a non-negative number, so this line gains one.",
    ]);
  });

  it("splices a literal string, and passes a character through", () => {
    expect(inMain(`char c = 'c';\nprintf("%s and %c\\n", "str", c);`)).toBe(
      'Put_Line ("str and " & C);',
    );
  });

  it("warns that %f cannot keep its precision", () => {
    expect(inMain(`double r = 1.5;\nprintf("ratio %f\\n", r);`)).toBe(
      "Put_Line (\"ratio\" & Long_Float'Image (R));",
    );
    expect(diags(`int main() { double r = 1.5; printf("ratio %f\\n", r); }`)).toEqual([
      "Ada backend: '%f' printed with 'Image — exponential form, and the precision is lost.",
    ]);
  });

  it("scanf reads and converts a line per value", () => {
    const c = `int a;
int b;
scanf("%d", &a);
scanf("%d %d", &a, &b);`;
    expect(inMain(c)).toBe(
      [
        "A := Integer'Value (Get_Line);",
        "A := Integer'Value (Get_Line);",
        "B := Integer'Value (Get_Line);",
      ].join("\n"),
    );
    expect(diags(`int main() { int a; int b; scanf("%d %d", &a, &b); }`)).toEqual([
      "Ada backend: scanf reads one line per value here; C's scanf splits on whitespace instead.",
    ]);
  });
});

describe("Ada backend: arithmetic", () => {
  it("leaves integer division alone and uses `rem`, not `mod`, for %", () => {
    // Ada's `/` truncates like C's, and `rem` takes the dividend's sign.
    expect(declsOf(`int a = 7;\nint b = 2;\nint q = a / b;\nint m = a % b;`)).toBe(
      [
        "A : Integer := 7;",
        "B : Integer := 2;",
        "Q : Integer := A / B;",
        "M : Integer := A rem B;",
      ].join("\n"),
    );
  });

  it("writes out the mixed-mode conversions Ada refuses to assume", () => {
    // `0` is not a Float in Ada and `Integer (X)` ROUNDS where C truncates, so
    // both directions have to be spelled out.
    const c = `int a = 7;
double d = a / 2.0;
float f = 0;
int t = d;`;
    expect(declsOf(c)).toBe(
      [
        "A : Integer := 7;",
        "D : Long_Float := Long_Float (A) / 2.0;",
        "F : Float := 0.0;",
        "T : Integer := Integer (Long_Float'Truncation (D));",
      ].join("\n"),
    );
    // The same conversion once the declaration has had to leave it behind.
    expect(inMain(`double d = 2.5;\nd = d + 1.0;\nint t = d;`)).toBe(
      ["D := D + 1.0;", "T := Integer (Long_Float'Truncation (D));"].join("\n"),
    );
  });

  it("the ternary becomes Ada's conditional expression", () => {
    expect(inMain(`int a = 1;\nint b = 2;\nint m = 0;\nm = a > b ? a : b;`)).toBe(
      "M := (if A > B then A else B);",
    );
  });

  it("there is no compound assignment, so the target is repeated", () => {
    expect(inMain(`int n = 1;\nn += 2;`)).toBe("N := N + 2;");
  });
});

describe("Ada backend: parenthesisation against Ada's own table", () => {
  it("brackets `not` because it binds tighter than `=`", () => {
    expect(inMain(`int a = 1;\nbool p = false;\np = !(a == 1);`)).toBe("P := not (A = 1);");
  });

  it("brackets a mix of and/or, which share one level in Ada", () => {
    const c = `int a = 1;
int b = 2;
int c = 3;
bool p = false;
p = a < b && c > a;
p = (a < b && c > a) || a == 1;`;
    expect(inMain(c)).toBe(
      [
        "P := A < B and then C > A;",
        "P := (A < B and then C > A) or else A = 1;",
      ].join("\n"),
    );
  });

  it("keeps the brackets arithmetic needs, and no others", () => {
    const c = `int a = 1;
int b = 2;
int c = 3;
int m = 0;
m = a - (b - c);
m = a * (b + c);
m = a - b - c;
m = -a + b;`;
    expect(inMain(c)).toBe(
      [
        "M := A - (B - C);",
        "M := A * (B + C);",
        "M := A - B - C;",
        "M := -A + B;",
      ].join("\n"),
    );
  });
});

describe("Ada backend: the program frame", () => {
  it("wraps globals and functions in one `procedure Main`", () => {
    const c = `int counter = 0;
void bump(void) { counter = counter + 1; }
int main() { bump(); return 0; }`;
    expect(out(c)).toBe(
      [
        "with Ada.Text_IO; use Ada.Text_IO;",
        "",
        "procedure Main is",
        "   Counter : Integer := 0;",
        "   procedure Bump is",
        "   begin",
        "      Counter := Counter + 1;",
        "   end Bump;",
        "begin",
        "   Bump;",
        "end Main;",
      ].join("\n"),
    );
  });

  it("declares a subprogram ahead of its body when a call runs forward", () => {
    const c = `int main() { return helper(); }
int helper(void) { return 1; }`;
    expect(out(c)).toBe(
      [
        "with Ada.Text_IO; use Ada.Text_IO;",
        "with Ada.Command_Line; use Ada.Command_Line;",
        "",
        "procedure Main is",
        "   function Helper return Integer;",
        "",
        "   function Helper return Integer is",
        "   begin",
        "      return 1;",
        "   end Helper;",
        "begin",
        "   Set_Exit_Status (Exit_Status (Helper));",
        "   return;",
        "end Main;",
      ].join("\n"),
    );
  });

  it("drops main's trailing `return 0` and routes a real status to Command_Line", () => {
    expect(inMain(`if (1) { return 2; }\nreturn 0;`)).toBe(
      ["if 1 /= 0 then", "   Set_Exit_Status (Exit_Status (2));", "   return;", "end if;"].join("\n"),
    );
  });

  it("renames around Ada's reserved words", () => {
    expect(declsOf(`int end = 1;\nint type = end + 1;`)).toBe(
      ["End_V : Integer := 1;", "Type_V : Integer := End_V + 1;"].join("\n"),
    );
  });

  it("emits a comment for an empty module", () => {
    expect(out(``)).toBe("-- (nothing to translate)");
  });
});

describe("Ada backend: diagnostics", () => {
  it("warns that Ada has no bitwise operators on signed integers", () => {
    expect(inMain(`int a = 8;\nint m = 0;\nm = a | 1;`)).toBe("M := A or 1;");
    expect(diags(`int main() { int a = 8; int m = 0; m = a | 1; }`)).toEqual([
      "Ada backend: bitwise '|' emitted as 'or' — Ada defines it for Boolean and modular types, not Integer.",
    ]);
  });

  it("rewrites shifts as powers of two, and says what that costs", () => {
    expect(inMain(`int a = 8;\nint m = 0;\nm = a << 2;\nm = a >> 1;`)).toBe(
      ["M := A * 2 ** 2;", "M := A / 2 ** 1;"].join("\n"),
    );
    expect(diags(`int main() { int a = 8; int m = 0; m = a << 2; }`)).toEqual([
      "Ada backend: '<<' rewritten as a power of two — exact for non-negative values only.",
    ]);
  });

  it("keeps a discarded function result inside a block, which Ada does allow", () => {
    const c = `int get_one(void) { return 1; }
int main() { get_one(); return 0; }`;
    const lines = out(c).split("\n");
    expect(lines.slice(lines.indexOf("begin") + 1, lines.lastIndexOf("end Main;"))).toEqual([
      "   declare",
      "      Discard_1 : constant Integer := Get_One;",
      "   begin",
      "      null;",
      "   end;",
    ]);
    expect(diags(c)).toEqual([
      "Ada backend: the result of 'get_one' is discarded, which Ada forbids; wrapped in a block.",
    ]);
  });

  it("warns that a comparison cannot be chained in Ada", () => {
    expect(diags(`int main() { int a = 1; bool p = a < 2 == 1; }`)).toEqual([
      "Ada backend: a comparison of comparisons has no Ada form — '==' is not chainable.",
    ]);
  });

  it("drops malloc and free, with the call left visible as a comment", () => {
    expect(inMain(`int *p = malloc(10);\nfree(p);`)).toBe(
      ["P := 0;", "-- free (…) dropped: Ada manages storage through its own types"].join("\n"),
    );
    expect(diags(`int main() { int *p = malloc(10); free(p); }`)).toEqual([
      "Ada backend: 'malloc' dropped — Ada manages storage through its own types.",
      "Ada backend: 'free' dropped — Ada manages storage through its own types.",
    ]);
  });

  it("pulls in Elementary_Functions for sqrt", () => {
    const c = `int main() { double g = sqrt(16.0); }`;
    expect(out(c).split("\n")[1]).toBe(
      "with Ada.Numerics.Elementary_Functions; use Ada.Numerics.Elementary_Functions;",
    );
  });
});
