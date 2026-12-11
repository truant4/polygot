import { describe, it, expect } from "vitest";
import { compose } from "../core/pipeline";
import { cFrontend } from "../frontends/c";
import { clojureBackend } from "./clojure";

const convert = (c: string) => compose(cFrontend, clojureBackend)(c);
const out = (c: string) => convert(c).code.trim();
const warnings = (c: string) =>
  convert(c).diagnostics.filter((d) => d.severity === "warning").map((d) => d.message);

/** Every form has to close; this is the one invariant a Lisp emitter can get wrong. */
const balance = (code: string) =>
  [...code].reduce((a, ch) => a + (ch === "(" ? 1 : ch === ")" ? -1 : 0), 0);

describe("clojure backend", () => {
  it("emits a comment for an empty module", () => {
    expect(convert("").code).toBe("; (nothing to translate)\n");
  });

  it("always ends with a newline", () => {
    expect(convert("int main() { return 0; }").code.endsWith("\n")).toBe(true);
  });

  it("emits a function with a return and -main for the entry point", () => {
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
      `(defn fact [n]
  (if (<= n 1)
    1
    (* n (fact (- n 1)))))

(defn -main [& _args]
  (printf "%d\\n" (fact 5)))`,
    );
  });

  it("prefers cond to nested ifs for an else-if chain", () => {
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
    ).toBe(`(defn grade [s]\n  (cond\n    (>= s 90) 1\n    (>= s 80) 2\n    :else 3))`);
  });

  it("renders the ternary as an if expression", () => {
    expect(out(`int maxi(int a, int b) { return a > b ? a : b; }`)).toBe(
      `(defn maxi [a b]\n  (if (> a b) a b))`,
    );
  });

  /* ---- loops --------------------------------------------------------- */

  it("uses doseq for a counting loop with no accumulator", () => {
    expect(
      out(`int main() {
  for (int i = 0; i < 3; i++) {
    printf("%d\\n", i);
  }
  return 0;
}`),
    ).toBe(`(defn -main [& _args]\n  (doseq [i (range 3)]\n    (printf "%d\\n" i)))`);
  });

  it("passes the step through to range", () => {
    expect(out(`int main() {
  for (int i = 0; i < 10; i += 3) {
    printf("%d\\n", i);
  }
  return 0;
}`)).toContain("(doseq [i (range 0 10 3)]");
  });

  it("descends with a negative step", () => {
    expect(out(`int main() {
  for (int i = 5; i > 0; i--) {
    printf("%d\\n", i);
  }
  return 0;
}`)).toContain("(doseq [i (range 5 0 -1)]");
  });

  it("uses reduce for a single accumulating assignment", () => {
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
      `(defn -main [& _args]
  (let [sum 0]
    (let [sum (reduce (fn [sum i] (+ sum i)) sum (range 10))]
      (printf "sum=%d\\n" sum))))`,
    );
  });

  it("threads a while loop's mutated names through loop/recur", () => {
    // Sequential `let` bindings rebind in order, which is C's assignment
    // semantics — no renaming pass is needed.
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
      `(defn -main [& _args]
  (let [n 100
        c 0]
    (let [[n c]
          (loop [n n
                 c c]
            (if (> n 1)
              (let [n (quot n 2)
                    c (+ c 1)]
                (recur n c))
              [n c]))]
      (printf "%d\\n" c))))`,
    );
  });

  it("keeps the assignment order a C body depends on", () => {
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
      `(defn gcd [a b]
  (let [[b a]
        (loop [b b
               a a]
          (if (not (== b 0))
            (let [t b
                  b (rem a b)
                  a t]
              (recur b a))
            [b a]))]
    a))`,
    );
  });

  it("keeps a do/while's test after the body", () => {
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
      `(defn -main [& _args]
  (let [i 0]
    (loop [i i]
      (do
        (printf "%d\\n" i)
        (let [i (+ i 1)]
          (if (< i 3)
            (recur i)
            i))))))`,
    );
  });

  it("rebinds a vector through assoc for an element assignment", () => {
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
      `(defn -main [& _args]
  (let [a (vec (repeat 5 0))]
    (let [[i a]
          (loop [i 0
                 a a]
            (if (< i 5)
              (let [a (assoc a i (* i i))]
                (recur (inc i) a))
              [i a]))]
      (printf "%d\\n" (nth a 3)))))`,
    );
  });

  it("keeps C's per-iteration retest when the body moves the bound", () => {
    // `(range 0 j)` would be built once, and `i` was declared outside the loop
    // so its final value is read afterwards.
    const code = out(`int main() {
  int i = 0;
  int j = 10;
  for (i = 0; i < j; i++) {
    j--;
  }
  printf("%d\\n", i);
  return 0;
}`);
    expect(code).not.toContain("reduce");
    expect(code).toBe(
      `(defn -main [& _args]
  (let [i 0
        j 10]
    (let [[i j]
          (loop [i 0
                 j j]
            (if (< i j)
              (let [j (- j 1)]
                (recur (inc i) j))
              [i j]))]
      (printf "%d\\n" i))))`,
    );
  });

  it("makes break a loop exit and continue a recur", () => {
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
      `(defn -main [& _args]
  (loop [i 0]
    (if (< i 10)
      (if (== i 3)
        (recur (inc i))
        (if (== i 6)
          i
          (do
            (printf "%d\\n" i)
            (recur (inc i)))))
      i)))`,
    );
    expect(warnings(src)).toEqual([]);
  });

  it("lets an early return out of a loop that also accumulates", () => {
    // Clojure is untyped, so the loop form can yield either the early value or
    // the result of whatever followed the loop. This is the case the Haskell
    // backend has to warn about.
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
    expect(out(src)).toBe(
      `(defn firstBig [a n]
  (let [seen 0]
    (loop [i 0
           seen seen]
      (if (< i n)
        (let [seen (+ seen 1)]
          (if (> (nth a i) 10)
            i
            (recur (inc i) seen)))
        seen))))`,
    );
    expect(warnings(src)).toEqual([]);
  });

  /* ---- the traps ----------------------------------------------------- */

  it("makes a numeric condition a real test, because 0 is truthy", () => {
    // `(if 0 a b)` takes the TRUE branch in Clojure. Emitting `(while n)` here
    // would run and give the wrong answer.
    const code = out(`int main() {
  int n = 5;
  while (n) {
    n--;
  }
  if (n) {
    printf("nonzero\\n");
  }
  return 0;
}`);
    expect(code).toContain("(if (not (zero? n))");
    expect(code).toContain("(when (not (zero? n))");
  });

  it("uses quot and rem, never / or mod, for C integer arithmetic", () => {
    // `(/ 7 2)` is the ratio 7/2 and `(mod -7 2)` is 1 where C gives -1.
    const code = out(`int main() {
  int a = 7;
  int b = 2;
  printf("%d %d\\n", a / b, a % b);
  return 0;
}`);
    expect(code).toContain("(quot a b)");
    expect(code).toContain("(rem a b)");
    expect(code).not.toContain("(mod ");
  });

  it("keeps real division for a float operand", () => {
    expect(out(`int main() {
  int b = 2;
  double x = 7.0;
  printf("%f\\n", x / b);
  return 0;
}`)).toContain("(/ x b)");
  });

  it("uses == rather than = for numbers", () => {
    // `(= 1 1.0)` is false; `==` compares across int and float as C does.
    expect(out(`int eq(int a, int b) { return a == b ? 1 : 0; }`)).toContain("(== a b)");
    expect(out(`int ne(int a, int b) { return a != b ? 1 : 0; }`)).toContain("(not (== a b))");
  });

  it("nests by construction instead of re-deriving precedence", () => {
    // C binds `|` looser than `==`. In an s-expression the grouping simply IS
    // the tree, so there is no precedence table to get wrong — only the
    // bool-to-int crossing has to be made explicit.
    expect(
      out(`int main() {
  int a = 1;
  int b = 2;
  int c = 3;
  printf("%d\\n", a | b == c);
  return 0;
}`),
    ).toBe(
      `(defn -main [& _args]
  (let [a 1
        b 2
        c 3]
    (printf "%d\\n" (bit-or a (if (== b c) 1 0)))))`,
    );
  });

  it("flattens an associative chain into one form", () => {
    expect(out(`int main() { printf("%d\\n", 1 + 2 + 3 + 4); return 0; }`)).toContain(
      "(+ 1 2 3 4)",
    );
  });

  it("uses println when there is nothing to format", () => {
    expect(
      out(`int main() {
  printf("Hello, world!\\n");
  puts("again");
  return 0;
}`),
    ).toBe(`(defn -main [& _args]\n  (do\n    (println "Hello, world!")\n    (println "again")))`);
  });

  it("coerces printf arguments Java's format would reject", () => {
    const code = out(`int main() {
  double x = 2.5;
  int n = 3;
  printf("%d %.1f\\n", x, n);
  return 0;
}`);
    expect(code).toContain("(long x)");
    expect(code).toContain("(double n)");
  });

  it("binds a scanf target rather than dropping the read", () => {
    expect(
      out(`int main() {
  int n;
  scanf("%d", &n);
  printf("%d\\n", n * 2);
  return 0;
}`),
    ).toBe(`(defn -main [& _args]\n  (let [n 0\n        n (read)]\n    (printf "%d\\n" (* n 2))))`);
  });

  it("puts a written-to global in an atom", () => {
    // The one place Clojure offers real mutable state, and the honest
    // translation of a C global — compare the Haskell backend, which has to
    // warn and drop the write.
    const src = `int total = 0;
void bump(int k) {
  total += k;
}
int main() {
  bump(3);
  printf("%d\\n", total);
  return 0;
}`;
    expect(out(src)).toBe(
      `(def total (atom 0))

(defn bump [k]
  (reset! total (+ @total k)))

(defn -main [& _args]
  (do
    (bump 3)
    (printf "%d\\n" @total)))`,
    );
    expect(warnings(src)).toEqual([]);
  });

  it("renames a top-level definition that would shadow clojure.core", () => {
    expect(out(`int find(int a[], int n) { return a[0]; }`)).toContain("(defn find* [a n]");
  });

  it("infers a vector parameter from how the body indexes it", () => {
    expect(out(`int first(int a[], int n) { return a[0]; }`)).toContain("(defn first* [a n]");
  });

  it("warns about memory calls instead of emitting them", () => {
    expect(warnings(`int main() { int x = malloc(4); free(x); return 0; }`)).toEqual([
      "Clojure backend: 'malloc' dropped — Clojure is garbage collected.",
      "Clojure backend: 'free' dropped — Clojure is garbage collected.",
    ]);
  });

  /* ---- the Lisp-specific invariant ----------------------------------- */

  it("closes every form it opens", () => {
    const programs = [
      `int main() { for (int i = 0; i < 3; i++) { if (i) { printf("%d\\n", i); } } return 0; }`,
      `int f(int n) { int s = 0; while (n) { s += n; n--; } return s; }`,
      `int main() { int a[3]; do { a[0] = 1; } while (a[0] < 2); return 0; }`,
      `int g(int x) { if (x > 1) { return 1; } else if (x > 0) { return 2; } return 3; }`,
    ];
    for (const p of programs) expect(balance(convert(p).code)).toBe(0);
  });
});

describe("clojure backend — nesting", () => {
  const out2 = (c: string) => compose(cFrontend, clojureBackend)(c).code.trim();

  it("reduces the inner loop inside the outer loop/recur", () => {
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
      `(defn sumsq [n]
  (let [t 0]
    (let [[i t]
          (loop [i 0
                 t t]
            (if (< i n)
              (let [t (reduce (fn [t j] (+ t (* i j))) t (range n))]
                (recur (inc i) t))
              [i t]))]
      t)))`,
    );
  });

  it("scopes a break to the inner loop only", () => {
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
      `(defn -main [& _args]
  (doseq [i (range 3)]
    (loop [j 0]
      (if (< j 3)
        (if (== j 1)
          j
          (do
            (printf "%d %d\\n" i j)
            (recur (inc j))))
        j))))`,
    );
  });
});
