import { describe, it, expect } from "vitest";
import { transpile } from "./c-to-python.js";

const t = (c) => transpile(c).trim();

describe("transpile: C -> Python subset", () => {
  it("for + if/else + printf, with main() flattened and return dropped", () => {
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
    expect(t(c)).toBe(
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

  it("function -> def, while loop, decrement, return kept inside def", () => {
    const c = `int factorial(int n) {
    int result = 1;
    while (n > 1) {
        result = result * n;
        n--;
    }
    return result;
}`;
    expect(t(c)).toBe(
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

  it("descending for -> range step -1, 1-D array, scanf", () => {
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
    expect(t(c)).toBe(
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

  it("boolean operators -> and/or/not, puts", () => {
    const c = `int main() {
    bool ok = true;
    if (ok && !false) {
        puts("yes");
    }
    return 0;
}`;
    expect(t(c)).toBe(
      ["ok = True", "if ok and not False:", '    print("yes")'].join("\n"),
    );
  });

  it("empty block -> pass", () => {
    expect(t(`int main() { while (1) {} }`)).toBe("while 1:\n    pass");
  });
});
