import { describe, it, expect } from "vitest";
import { compose } from "../core/pipeline";
import { cFrontend } from "../frontends/c";
import { ocamlBackend } from "./ocaml";

const convert = (c: string) => compose(cFrontend, ocamlBackend)(c);
const out = (c: string) => convert(c).code.trim();
const warnings = (c: string) => convert(c).diagnostics.filter((d) => d.severity === "warning").map((d) => d.message);

describe("ocaml backend", () => {
  it("emits a comment for an empty module", () => {
    expect(convert("").code).toBe("(* (nothing to translate) *)\n");
  });

  it("always ends with a newline", () => {
    expect(convert("int main() { return 0; }").code.endsWith("\n")).toBe(true);
  });

  it("turns an early return into if/then/else and main into `let ()`", () => {
    expect(
      out(`int fact(int n) {
  if (n <= 1) {
    return 1;
  }
  return n * fact(n - 1);
}
int main() {
  printf("%d\\n", fact(5));
  return 0;
}`),
    ).toBe(
      `let rec fact (n : int) : int =
  if n <= 1 then begin
    1
  end else begin
    n * fact (n - 1)
  end

let () =
  Printf.printf "%d\\n" (fact 5)`,
    );
  });

  it("collapses an else-if chain", () => {
    expect(
      out(`int grade(int s) {
  if (s >= 90) {
    return 1;
  } else if (s >= 80) {
    return 2;
  } else {
    return 3;
  }
}`),
    ).toBe(
      `let rec grade (s : int) : int =
  if s >= 90 then begin
    1
  end else if s >= 80 then begin
    2
  end else begin
    3
  end`,
    );
  });

  it("emits a real `for` for a counting loop and a ref for the accumulator", () => {
    expect(
      out(`int main() {
  int sum = 0;
  for (int i = 0; i < 10; i++) {
    sum += i;
  }
  printf("sum=%d\\n", sum);
  return 0;
}`),
    ).toBe(
      `let () =
  let sum = ref (0) in
  for i = 0 to 9 do
    sum := !sum + i
  done;
  Printf.printf "sum=%d\\n" !sum`,
    );
  });

  it("emits `downto` for a descending range", () => {
    expect(
      out(`int main() {
  for (int i = 5; i > 0; i--) {
    printf("%d\\n", i);
  }
  return 0;
}`),
    ).toBe(
      `let () =
  for i = 5 downto 1 do
    Printf.printf "%d\\n" i
  done`,
    );
  });

  it("drives a ref counter when the step is not one", () => {
    expect(
      out(`int main() {
  for (int i = 0; i < 10; i += 3) {
    printf("%d\\n", i);
  }
  return 0;
}`),
    ).toBe(
      `let () =
  begin
    let __step_1 = ref (0) in
    while !__step_1 < 10 do
      let i = !__step_1 in
      Printf.printf "%d\\n" i;
      __step_1 := !__step_1 + 3
    done
  end`,
    );
  });

  it("keeps C's per-iteration retest when the body moves the bound", () => {
    // `for` would read `j` once; C re-tests `i < j` every iteration, and `i`
    // was declared outside the loop so its final value is observable.
    expect(
      out(`int main() {
  int i = 0;
  int j = 10;
  for (i = 0; i < j; i++) {
    j--;
  }
  printf("%d\\n", i);
  return 0;
}`),
    ).toBe(
      `let () =
  let i = ref (0) in
  let j = ref (10) in
  i := 0;
  while !i < !j do
    j := !j - 1;
    i := !i + 1
  done;
  Printf.printf "%d\\n" !i`,
    );
  });

  it("emits a while loop with ref cells", () => {
    expect(
      out(`int main() {
  int n = 100;
  int c = 0;
  while (n > 1) {
    n = n / 2;
    c++;
  }
  printf("%d\\n", c);
  return 0;
}`),
    ).toBe(
      `let () =
  let n = ref (100) in
  let c = ref (0) in
  while !n > 1 do
    n := !n / 2;
    c := !c + 1
  done;
  Printf.printf "%d\\n" !c`,
    );
  });

  it("turns do/while into a tail-recursive local, keeping the condition", () => {
    expect(
      out(`int main() {
  int i = 0;
  do {
    printf("%d\\n", i);
    i++;
  } while (i < 3);
  return 0;
}`),
    ).toBe(
      `let () =
  let i = ref (0) in
  begin
    let rec __do_1 () =
      Printf.printf "%d\\n" !i;
      i := !i + 1;
      if !i < 3 then __do_1 ()
    in __do_1 ()
  end`,
    );
  });

  it("uses Array.make and in-place element assignment", () => {
    expect(
      out(`int main() {
  int a[5];
  for (int i = 0; i < 5; i++) {
    a[i] = i * i;
  }
  printf("%d\\n", a[3]);
  return 0;
}`),
    ).toBe(
      `let () =
  let a = Array.make 5 0 in
  for i = 0 to 4 do
    a.(i) <- i * i
  done;
  Printf.printf "%d\\n" a.(3)`,
    );
  });

  it("infers an array parameter from how the body indexes it", () => {
    // The C frontend types `int a[]` as plain `int`; `(a : int)` would not compile.
    expect(
      out(`int first(int a[], int n) {
  return a[0];
}`),
    ).toBe(
      `let rec first (a : int array) (n : int) : int =
  a.(0)`,
    );
  });

  it("leaves integer division alone and dots float division", () => {
    // OCaml's `/` truncates exactly like C's; `/.` is a different operator and
    // refuses an int operand outright, so the promotion has to be written out.
    expect(
      out(`int main() {
  int a = 7;
  int b = 2;
  printf("%d\\n", a / b);
  double x = 7.0;
  printf("%f\\n", x / b);
  return 0;
}`),
    ).toBe(
      `let () =
  let a = 7 in
  let b = 2 in
  Printf.printf "%d\\n" (a / b);
  let x = 7.0 in
  Printf.printf "%f\\n" (x /. float_of_int b)`,
    );
  });

  it("promotes an int argument for a float conversion", () => {
    expect(
      out(`int main() {
  int n = 3;
  printf("%.2f\\n", n);
  return 0;
}`),
    ).toBe(`let () =\n  let n = 3 in\n  Printf.printf "%.2f\\n" (float_of_int n)`);
  });

  it("renders the ternary as a parenthesised if-expression", () => {
    expect(
      out(`int maxi(int a, int b) {
  return a > b ? a : b;
}`),
    ).toBe(`let rec maxi (a : int) (b : int) : int =\n  (if a > b then a else b)`);
  });

  it("uses print_string / print_endline when there is nothing to format", () => {
    expect(
      out(`int main() {
  printf("Hello, world!\\n");
  puts("again");
  return 0;
}`),
    ).toBe(`let () =\n  print_string "Hello, world!\\n";\n  print_endline "again"`);
  });

  it("re-derives parentheses from OCaml's table, not C's", () => {
    // C binds `|` looser than `==`; OCaml's `lor` sits with `*` and binds
    // TIGHTER, so the grouping has to be written back in. The comparison then
    // has to be turned back into an int, because OCaml's bool is not one.
    expect(
      out(`int main() {
  int a = 1;
  int b = 2;
  int c = 3;
  printf("%d\\n", a | b == c);
  return 0;
}`),
    ).toBe(
      `let () =
  let a = 1 in
  let b = 2 in
  let c = 3 in
  Printf.printf "%d\\n" (a lor (if b = c then 1 else 0))`,
    );
  });

  it("maps != to <> and ! to not, and makes `while (n)` a real test", () => {
    expect(
      out(`int main() {
  int n = 5;
  while (n) {
    if (!(n != 3)) {
      n = 0;
    }
    n--;
  }
  return 0;
}`),
    ).toBe(
      `let () =
  let n = ref (5) in
  while !n <> 0 do
    if not (!n <> 3) then begin
      n := 0
    end;
    n := !n - 1
  done`,
    );
  });

  it("escapes a return from inside a loop with a local exception", () => {
    expect(
      out(`int find(int a[], int n, int t) {
  for (int i = 0; i < n; i++) {
    if (a[i] == t) {
      return i;
    }
  }
  return -1;
}`),
    ).toBe(
      `let rec find (a : int array) (n : int) (t : int) : int =
  let exception Ret_find of int in
  try
    for i = 0 to n - 1 do
      if a.(i) = t then begin
        raise (Ret_find (i))
      end
    done;
    raise (Ret_find (-1))
  with Ret_find __ret -> __ret`,
    );
  });

  it("encodes break and continue as local exceptions", () => {
    // Caught outside the loop it is a break; caught inside the body it is a
    // continue. No diagnostic, because neither is an approximation.
    const src = `int main() {
  for (int i = 0; i < 10; i++) {
    if (i == 3) {
      continue;
    }
    if (i == 6) {
      break;
    }
    printf("%d\\n", i);
  }
  return 0;
}`;
    expect(out(src)).toBe(
      `let () =
  begin
    let exception Break_1 in
    try
      for i = 0 to 9 do
        let exception Continue_2 in
        try
          if i = 3 then begin
            raise Continue_2
          end;
          if i = 6 then begin
            raise Break_1
          end;
          Printf.printf "%d\\n" i
        with Continue_2 -> ()
      done
    with Break_1 -> ()
  end`,
    );
    expect(warnings(src)).toEqual([]);
  });

  it("makes a written-to global a ref", () => {
    expect(
      out(`int total = 0;
void bump(int k) {
  total += k;
}
int main() {
  bump(3);
  printf("%d\\n", total);
  return 0;
}`),
    ).toBe(
      `let total = ref (0)

let rec bump (k : int) : unit =
  total := !total + k

let () =
  bump 3;
  Printf.printf "%d\\n" !total`,
    );
  });

  it("casts with int_of_float / float_of_int rather than silently", () => {
    expect(
      out(`int main() {
  double x = 2.7;
  int n = (int) x;
  double y = (double) n;
  printf("%d %f\\n", n, y);
  return 0;
}`),
    ).toBe(
      `let () =
  let x = 2.7 in
  let n = int_of_float x in
  let y = float_of_int n in
  Printf.printf "%d %f\\n" n y`,
    );
  });

  it("warns about memory calls instead of emitting them", () => {
    const src = `int main() {
  int x = malloc(4);
  free(x);
  return 0;
}`;
    expect(warnings(src)).toEqual([
      "OCaml backend: 'malloc' dropped — OCaml is garbage collected.",
      "OCaml backend: 'free' dropped — OCaml is garbage collected.",
    ]);
  });
});

describe("ocaml backend — nesting", () => {
  const out2 = (c: string) => compose(cFrontend, ocamlBackend)(c).code.trim();

  it("nests two for loops over one ref accumulator", () => {
    expect(
      out2(`int sumsq(int n) {
  int t = 0;
  for (int i = 0; i < n; i++) {
    for (int j = 0; j < n; j++) {
      t += i * j;
    }
  }
  return t;
}`),
    ).toBe(
      `let rec sumsq (n : int) : int =
  let t = ref (0) in
  for i = 0 to n - 1 do
    for j = 0 to n - 1 do
      t := !t + i * j
    done
  done;
  !t`,
    );
  });

  it("scopes a break exception to the inner loop only", () => {
    expect(
      out2(`int main() {
  for (int i = 0; i < 3; i++) {
    for (int j = 0; j < 3; j++) {
      if (j == 1) {
        break;
      }
      printf("%d %d\\n", i, j);
    }
  }
  return 0;
}`),
    ).toBe(
      `let () =
  for i = 0 to 2 do
    begin
      let exception Break_1 in
      try
        for j = 0 to 2 do
          if j = 1 then begin
            raise Break_1
          end;
          Printf.printf "%d %d\\n" i j
        done
      with Break_1 -> ()
    end
  done`,
    );
  });
});
