"""Convert C through every backend that has a local toolchain, run it, and
compare its output against the gcc-compiled original. Anything that differs is
a real bug, not a style quibble."""
import json, pathlib, subprocess, sys, tempfile, urllib.request, os

API = "http://localhost:3000/api/convert"

PROGS = {
"arith+intdiv": r'''
#include <stdio.h>
int main() { int a = 17; int b = 5; printf("%d %d %d\n", a / b, a % b, a * b); return 0; }''',

"factorial": r'''
#include <stdio.h>
int fact(int n) { int r = 1; while (n > 1) { r = r * n; n--; } return r; }
int main() { for (int i = 1; i <= 6; i++) { printf("%d %d\n", i, fact(i)); } return 0; }''',

"loops+break": r'''
#include <stdio.h>
int main() {
  for (int i = 0; i < 4; i++) {
    for (int j = 0; j < 4; j++) {
      if (j == 2) { continue; }
      if (j == 3) { break; }
      printf("%d %d\n", i, j);
    } }
  return 0; }''',

"do-while": r'''
#include <stdio.h>
int main() { int n = 0; do { printf("%d\n", n); n = n + 2; } while (n < 7); return 0; }''',

"ternary+elseif": r'''
#include <stdio.h>
int main() {
  for (int i = 0; i < 5; i++) {
    int s = i % 2 == 0 ? 10 : 20;
    if (i == 0) { printf("zero %d\n", s); }
    else if (i == 1) { printf("one %d\n", s); }
    else { printf("many %d\n", s); }
  } return 0; }''',

"arrays": r'''
#include <stdio.h>
int main() {
  int a[5];
  for (int i = 0; i < 5; i++) { a[i] = i * i; }
  int sum = 0;
  for (int i = 0; i < 5; i++) { sum = sum + a[i]; }
  printf("%d %d\n", sum, a[4]);
  return 0; }''',
}

# id -> (file extension, build commands, run command)
TARGETS = {
  "python":     ("py",  [],                                   [sys.executable, "-I", "t.py"]),
  "rust":       ("rs",  [["rustc", "-A", "warnings", "-o", "trs", "t.rs"]], ["./trs"]),
  "javascript": ("js",  [],                                   ["node", "t.js"]),
  "typescript": ("ts",  [],                                   ["node", "--experimental-strip-types", "t.ts"]),
  "php":        ("php", [],                                   ["php", "t.php"]),
}

def convert(src, to):
    req = urllib.request.Request(API,
        data=json.dumps({"from": "c", "to": to, "source": src}).encode(),
        headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.load(r)
    except Exception as e:
        return {"error": str(e)}

def main():
    # Build in a temp dir: the generated sources and binaries are throwaway and
    # must not land in the repo.
    os.chdir(tempfile.mkdtemp(prefix="polyglot-equiv-"))
    only = sys.argv[1:] or list(TARGETS)
    results = {}

    for name, src in PROGS.items():
        pathlib.Path("t.c").write_text(src)
        if subprocess.run(["gcc", "-w", "-o", "tc", "t.c"], capture_output=True).returncode != 0:
            print(f"SKIP {name}: C did not compile"); continue
        expected = subprocess.run(["./tc"], capture_output=True, text=True, timeout=10).stdout

        for lang in only:
            ext, builds, run = TARGETS[lang]
            r = convert(src, lang)
            slot = results.setdefault(lang, {"ok": 0, "fail": 0, "notes": []})
            if "code" not in r:
                slot["fail"] += 1; slot["notes"].append(f"{name}: no converter ({r.get('error','?')})"); continue

            pathlib.Path(f"t.{ext}").write_text(r["code"])
            bad = None
            for b in builds:
                p = subprocess.run(b, capture_output=True, text=True)
                if p.returncode != 0:
                    bad = "build: " + (p.stderr.strip().splitlines() or ["?"])[-1][:120]; break
            if not bad:
                try:
                    p = subprocess.run(run, capture_output=True, text=True, timeout=10)
                    if p.returncode != 0:
                        bad = "run: " + (p.stderr.strip().splitlines() or ["?"])[-1][:120]
                    elif p.stdout != expected:
                        bad = f"output differs: got {p.stdout!r} want {expected!r}"
                except subprocess.TimeoutExpired:
                    bad = "HANG (did not terminate)"
            if bad: slot["fail"] += 1; slot["notes"].append(f"{name}: {bad}")
            else:   slot["ok"] += 1

    print(f"\n{'language':<12} {'match':>6} {'fail':>6}")
    print("  " + "-" * 26)
    for lang in only:
        s = results.get(lang, {"ok": 0, "fail": 0, "notes": []})
        print(f"{lang:<12} {s['ok']:>6} {s['fail']:>6}")
        for n in s["notes"][:4]:
            print(f"      - {n}")

main()
