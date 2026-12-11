import { describe, it, expect } from "vitest";
import { compose } from "./core/pipeline";
import { cFrontend } from "./frontends/c";
import { pythonBackend } from "./backends/python";

// This drives the NEW pipeline (frontend → IR → backend). The registry keeps
// pointing at the legacy adapter until all of this is green, so the live app
// never breaks mid-migration. When everything below passes, flip the
// "c->python" entry in lib/core/registry.ts to compose(cFrontend, pythonBackend).
const convert = compose(cFrontend, pythonBackend);
const py = (c: string) => convert(c).code.trim();

describe("pipeline: C -> IR -> Python", () => {
  // ✅ WORKED EXAMPLE — these pass now.
  it("VarDecl with initializers", () => {
    expect(py(`int main() { int x = 5; int y = 10; }`)).toBe("x = 5\ny = 10");
  });

  it("VarDecl without initializer uses the type's default", () => {
    expect(py(`int main() { int n; bool ok; }`)).toBe("n = 0\nok = False");
  });

  it("def with params (non-main keeps structure)", () => {
    // factorial's body is flat-parsed for now; the while loop isn't modeled yet,
    // so it shows up as a `# TODO` — proving the escape hatch works.
    expect(py(`int inc(int n) { int r = 1; }`)).toBe("def inc(n):\n    r = 1");
  });

  // 👉 YOUR TURN — un-skip and make each pass (copy expected output from the
  //    legacy spec in lib/legacy/c-to-python.test.js). Suggested order:
  it.todo("factorial: def, while, assign, return, n-- → n -= 1");
  it.todo("booleans: && || ! → and or not, true → True, puts → print");
  it.todo("empty block: while (1) {} → while 1:\\n    pass");
  it.todo("for + if/else + printf → f-string, main flattened");
  it.todo("descending for, 1-D array, scanf → input()");
});
