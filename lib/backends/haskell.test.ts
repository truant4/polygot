import { describe, it, expect } from "vitest";
import { compose } from "../core/pipeline";
import { cFrontend } from "../frontends/c";
import { haskellBackend } from "./haskell";

const convert = (c: string) => compose(cFrontend, haskellBackend)(c);
const out = (c: string) => convert(c).code.trim();
const warnings = (c: string) =>
  convert(c).diagnostics.filter((d) => d.severity === "warning").map((d) => d.message);

describe("haskell backend", () => {
  it("emits a comment for an empty module", () => {
    expect(convert("").code).toBe("-- (nothing to translate)\n");
  });

  it("always ends with a newline", () => {
    expect(convert("int main() { return 0; }").code.endsWith("\n")).toBe(true);
  });

  /* ---- which functions are in IO ------------------------------------- */

  it("keeps a pure function pure and puts only main in IO", () => {
    // The signatures are the whole point: `fact` must NOT be IO, `main` must be.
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
      `import Text.Printf (printf)

fact :: Int -> Int
fact n = if n <= 1 then 1 else n * fact (n - 1)

main :: IO ()
main = do
  printf "%d\\n" (fact 5)`,
    );
  });

  it("puts a void function in IO and a value function used purely out of it", () => {
    expect(
      out(`int square(int x) {
  return x * x;
}
void greet(int n) {
  printf("hi %d\\n", n);
}
int main() {
  greet(square(2));
  return 0;
}`),
    ).toBe(
      `import Text.Printf (printf)

square :: Int -> Int
square x = x * x

greet :: Int -> IO ()
greet n = do
  printf "hi %d\\n" n

main :: IO ()
main = do
  greet (square 2)`,
    );
  });

  it("propagates IO through the call graph", () => {
    // `shout` does no I/O itself but calls something that does, so it is IO too.
    const code = out(`void emit(int n) {
  printf("%d\\n", n);
}
int shout(int n) {
  emit(n);
  return n;
}
int main() {
  shout(1);
  return 0;
}`);
    expect(code).toContain("emit :: Int -> IO ()");
    expect(code).toContain("shout :: Int -> IO Int");
  });

  it("collapses an else-if chain into one expression", () => {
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
    ).toBe(`grade :: Int -> Int\ngrade s = if s >= 90 then 1 else if s >= 80 then 2 else 3`);
  });

  it("renders the ternary without redundant parentheses", () => {
    expect(
      out(`int maxi(int a, int b) {
  return a > b ? a : b;
}`),
    ).toBe(`maxi :: Int -> Int -> Int\nmaxi a b = if a > b then a else b`);
  });

  /* ---- strategy 1: folds and forM_ ----------------------------------- */

  it("turns a counting loop with no accumulator into forM_", () => {
    expect(
      out(`int main() {
  for (int i = 0; i < 3; i++) {
    printf("%d\\n", i);
  }
  return 0;
}`),
    ).toBe(
      `import Control.Monad (forM_)
import Text.Printf (printf)

main :: IO ()
main = do
  forM_ [0 .. 2] $ \\i -> do
    printf "%d\\n" i`,
    );
  });

  it("builds a stepped range rather than a counter", () => {
    expect(out(`int main() {
  for (int i = 0; i < 10; i += 3) {
    printf("%d\\n", i);
  }
  return 0;
}`)).toContain("forM_ [0, 3 .. 9] $ \\i -> do");
  });

  it("descends with a from-then-to range", () => {
    expect(out(`int main() {
  for (int i = 5; i > 0; i--) {
    printf("%d\\n", i);
  }
  return 0;
}`)).toContain("forM_ [5, 4 .. 1] $ \\i -> do");
  });

  it("turns a single accumulating assignment into foldl'", () => {
    // `sum += i` over a range IS a fold; this is the case the IR keeps
    // ForRange separate from ForC for.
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
      `import Data.List (foldl')
import Text.Printf (printf)

main :: IO ()
main = do
  let sum_ = 0
  let sum_1 = foldl' (\\acc i -> acc + i) sum_ [0 .. 9]
  printf "sum=%d\\n" sum_1`,
    );
  });

  it("folds inside a pure function too", () => {
    expect(
      out(`int total(int n) {
  int sum = 0;
  for (int i = 0; i <= n; i++) {
    sum += i;
  }
  return sum;
}`),
    ).toBe(
      `import Data.List (foldl')

total :: Int -> Int
total n =
  let sum_ = 0 in
  let sum_1 = foldl' (\\acc i -> acc + i) sum_ [0 .. n] in
  sum_1`,
    );
  });

  it("refuses the fold when the body moves the loop bound", () => {
    // `[0 .. j - 1]` would be built once; C re-tests `i < j` every iteration,
    // so folding here would compute a different answer.
    const code = out(`int main() {
  int i = 0;
  int j = 10;
  for (i = 0; i < j; i++) {
    j--;
  }
  printf("%d\\n", i);
  return 0;
}`);
    expect(code).not.toContain("foldl'");
    expect(code).toBe(
      `import Text.Printf (printf)

main :: IO ()
main = do
  let i = 0
  let j = 10
  let
    go i_1 j_2 =
      if i_1 < j_2
        then do
          let j_3 = j_2 - 1
          go (i_1 + 1) j_3
        else return (i_1, j_2)
  (i_4, j_5) <- go 0 j
  printf "%d\\n" i_4`,
    );
  });

  /* ---- strategy 2: tail-recursive accumulators ----------------------- */

  it("threads a while loop's mutated names through a recursive helper", () => {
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
      `import Text.Printf (printf)

main :: IO ()
main = do
  let n = 100
  let c = 0
  let
    go n_1 c_2 =
      if n_1 > 1
        then do
          let n_3 = n_1 \`quot\` 2
          let c_4 = c_2 + 1
          go n_3 c_4
        else return (n_1, c_2)
  (n_5, c_6) <- go n c
  printf "%d\\n" c_6`,
    );
  });

  it("threads accumulators in a pure function, in SSA order", () => {
    // `b = a % b; a = t` has to see the values as of each statement, which is
    // what the fresh binding per assignment buys.
    expect(
      out(`int gcd(int a, int b) {
  while (b != 0) {
    int t = b;
    b = a % b;
    a = t;
  }
  return a;
}`),
    ).toBe(
      `gcd_ :: Int -> Int -> Int
gcd_ a b =
  let
    go b_1 a_2 =
      if b_1 /= 0
        then
          let t = b_1 in
          let b_3 = a_2 \`rem\` b_1 in
          let a_4 = t in
          go b_3 a_4
        else (b_1, a_2)
    (b_5, a_6) = go b a
  in
  a_6`,
    );
  });

  it("keeps a do/while's test after its body", () => {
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
      `import Text.Printf (printf)

main :: IO ()
main = do
  let i = 0
  let
    go i_1 = do
      printf "%d\\n" i_1
      let i_2 = i_1 + 1
      if i_2 < 3
        then go i_2
        else return i_2
  i_3 <- go i
  return ()`,
    );
  });

  it("rebuilds the list for an element assignment", () => {
    // Lists are immutable, so a write rebinds the whole list. O(n) where C is
    // O(1), but it is the right answer.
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
      `import Text.Printf (printf)

main :: IO ()
main = do
  let a = replicate 5 0
  let
    go i a_1 =
      if i < 5
        then do
          let a_2 = take i a_1 ++ [i * i] ++ drop (i + 1) a_1
          go (i + 1) a_2
        else return (i, a_1)
  (i_3, a_4) <- go 0 a
  printf "%d\\n" (a_4 !! 3)`,
    );
  });

  it("gives `go` the function's own result type for a search loop", () => {
    // `for (…) if (…) return i;  return -1;` — `return` inside the loop is
    // just that value, and leaving the loop runs what came after it.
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
      `find :: [Int] -> Int -> Int -> Int
find a n t =
  let
    go i =
      if i < n
        then if a !! i == t then i else go (i + 1)
        else (-1)
  in go 0`,
    );
  });

  it("makes break a loop exit and continue a recursive call", () => {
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
      `import Text.Printf (printf)

main :: IO ()
main = do
  let
    go i =
      if i < 10
        then do
          if i == 3
            then do
              go (i + 1)
            else do
              if i == 6
                then do
                  return i
                else do
                  printf "%d\\n" i
                  go (i + 1)
        else return i
  i_1 <- go 0
  return ()`,
    );
    expect(warnings(src)).toEqual([]);
  });

  /* ---- arithmetic and types ------------------------------------------ */

  it("uses quot and rem, not div and mod", () => {
    // `div` floors and C truncates toward zero: `-7 / 2` is -4 with div and
    // -3 in C. Getting this wrong is a silently wrong answer for negatives.
    const code = out(`int main() {
  int a = 7;
  int b = 2;
  printf("%d %d\\n", a / b, a % b);
  return 0;
}`);
    expect(code).toContain("a `quot` b");
    expect(code).toContain("a `rem` b");
    expect(code).not.toContain("`div`");
  });

  it("promotes an int operand for float division", () => {
    expect(
      out(`int main() {
  int b = 2;
  double x = 7.0;
  printf("%f\\n", x / b);
  return 0;
}`),
    ).toBe(
      `import Text.Printf (printf)

main :: IO ()
main = do
  let b = 2
  let x = 7.0
  printf "%f\\n" (x / (fromIntegral b :: Double))`,
    );
  });

  it("re-derives parentheses from Haskell's fixities, not C's", () => {
    // C binds `|` looser than `==`; Haskell's `.|.` is infixl 5 and `==` is
    // infix 4, so the grouping has to be written back in — and the comparison
    // turned into an Int, because Haskell's Bool is not one.
    expect(
      out(`int main() {
  int a = 1;
  int b = 2;
  int c = 3;
  printf("%d\\n", a | b == c);
  return 0;
}`),
    ).toBe(
      `import Data.Bits ((.&.), (.|.), complement, shiftL, shiftR, xor)
import Text.Printf (printf)

main :: IO ()
main = do
  let a = 1
  let b = 2
  let c = 3
  printf "%d\\n" (a .|. (if b == c then 1 else 0))`,
    );
  });

  it("maps != to /= and makes `while (n)` an explicit test", () => {
    const code = out(`int main() {
  int n = 5;
  while (n) {
    n--;
  }
  return 0;
}`);
    expect(code).toContain("if n_1 /= 0");
  });

  it("renames around Prelude clashes", () => {
    // A top-level `sum` or `gcd` compiles but every use of it is then an
    // ambiguous occurrence.
    expect(out(`int gcd(int a, int b) { return a; }`)).toContain("gcd_ :: Int -> Int -> Int");
  });

  it("infers a list parameter from how the body indexes it", () => {
    expect(out(`int first(int a[], int n) { return a[0]; }`)).toBe(
      `first :: [Int] -> Int -> Int\nfirst a n = a !! 0`,
    );
  });

  it("uses putStrLn when there is nothing to format", () => {
    expect(
      out(`int main() {
  printf("Hello, world!\\n");
  puts("again");
  return 0;
}`),
    ).toBe(`main :: IO ()\nmain = do\n  putStrLn "Hello, world!"\n  putStrLn "again"`);
  });

  it("truncates a float handed to %d and promotes an int handed to %f", () => {
    const code = out(`int main() {
  double x = 2.5;
  int n = 3;
  printf("%d %.1f\\n", x, n);
  return 0;
}`);
    expect(code).toContain("(truncate x :: Int)");
    expect(code).toContain("(fromIntegral n :: Double)");
  });

  /* ---- the honest gaps ----------------------------------------------- */

  it("warns that a written-to global cannot be represented", () => {
    const src = `int total = 0;
void bump(int k) {
  total += k;
}
int main() {
  bump(3);
  printf("%d\\n", total);
  return 0;
}`;
    // There is no mutable top-level binding in Haskell, so `bump` becomes a
    // no-op and the read sees 0 — flagged rather than emitted quietly.
    expect(warnings(src)).toEqual([
      "Haskell backend: 'total' is a global — Haskell has no mutable top-level binding, so this write was dropped.",
      "Haskell backend: 'total' is a global the program writes to — Haskell has no mutable top-level binding, so the reads see its initial value.",
    ]);
    expect(out(src)).toContain("bump k = do\n  return ()");
  });

  it("warns when a loop both accumulates and returns early", () => {
    const src = `int firstBig(int a[], int n) {
  int seen = 0;
  for (int i = 0; i < n; i++) {
    seen += 1;
    if (a[i] > 10) {
      return i;
    }
  }
  return seen;
}`;
    expect(warnings(src)).toContain(
      "Haskell backend: this loop both accumulates and returns early; the early returns were dropped, so it runs to completion.",
    );
  });

  it("warns about memory calls instead of emitting them", () => {
    expect(warnings(`int main() { int x = malloc(4); free(x); return 0; }`)).toEqual([
      "Haskell backend: 'malloc' dropped — Haskell is garbage collected.",
      "Haskell backend: 'free' dropped — Haskell is garbage collected.",
    ]);
  });
});

describe("haskell backend — nesting", () => {
  const out2 = (c: string) => compose(cFrontend, haskellBackend)(c).code.trim();

  it("folds the inner loop inside the outer recursion", () => {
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
      `import Data.List (foldl')

sumsq :: Int -> Int
sumsq n =
  let t = 0 in
  let
    go i t_1 =
      if i < n
        then
          let t_2 = foldl' (\\acc j -> acc + i * j) t_1 [0 .. n - 1] in
          go (i + 1) t_2
        else (i, t_1)
    (i_3, t_4) = go 0 t
  in
  t_4`,
    );
  });

  it("closes a do block that would otherwise end on a bind", () => {
    // The inner loop's result bind is the last statement of the forM_ lambda,
    // and a `do` block cannot end on `x <- …`.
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
      `import Control.Monad (forM_)
import Text.Printf (printf)

main :: IO ()
main = do
  forM_ [0 .. 2] $ \\i -> do
    let
      go j =
        if j < 3
          then do
            if j == 1
              then do
                return j
              else do
                printf "%d %d\\n" i j
                go (j + 1)
          else return j
    j_1 <- go 0
    return ()`,
    );
  });
});
