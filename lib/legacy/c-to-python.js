function stripComments(src) {
  let out = "",
    i = 0,
    inStr = false,
    q = "";
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (inStr) {
      out += c;
      if (c === "\\") {
        out += src[i + 1] || "";
        i += 2;
        continue;
      }
      if (c === q) inStr = false;
      i++;
      continue;
    }
    if (c === '"' || c === "'") {
      inStr = true;
      q = c;
      out += c;
      i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

function stripPreprocessor(src) {
  return src
    .split("\n")
    .filter((l) => !l.trim().startsWith("#"))
    .join("\n");
}

function splitTopLevel(str, sep) {
  const res = [];
  let buf = "",
    depth = 0,
    inStr = false,
    q = "";
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    if (inStr) {
      buf += c;
      if (c === "\\") {
        buf += str[i + 1] || "";
        i++;
        continue;
      }
      if (c === q) inStr = false;
      continue;
    }
    if (c === '"' || c === "'") {
      inStr = true;
      q = c;
      buf += c;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") {
      depth++;
      buf += c;
      continue;
    }
    if (c === ")" || c === "]" || c === "}") {
      depth--;
      buf += c;
      continue;
    }
    if (c === sep && depth === 0) {
      res.push(buf);
      buf = "";
      continue;
    }
    buf += c;
  }
  res.push(buf);
  return res;
}

function parenContent(text) {
  const i = text.indexOf("(");
  if (i < 0) return "";
  let depth = 0;
  for (let j = i; j < text.length; j++) {
    const c = text[j];
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) return text.slice(i + 1, j);
    }
  }
  return text.slice(i + 1);
}

function translateExpr(e) {
  let s = " " + e + " ";
  s = s.replace(/!=/g, "\u0000NE\u0000");
  s = s.replace(/&&/g, " and ");
  s = s.replace(/\|\|/g, " or ");
  s = s.replace(/(^|[^<>=!])!(?!=)/g, "$1 not ");
  s = s.replace(/\u0000NE\u0000/g, "!=");
  s = s
    .replace(/\btrue\b/g, "True")
    .replace(/\bfalse\b/g, "False")
    .replace(/\bNULL\b/g, "None");
  return s.replace(/\s+/g, " ").trim();
}

function incLiteral(bound, d) {
  if (/^-?\d+$/.test(bound)) return String(Number(bound) + d);
  return d > 0 ? `${bound} + ${d}` : `${bound} - ${Math.abs(d)}`;
}

function parseIncr(incrRaw, v) {
  incrRaw = incrRaw.trim();
  if (incrRaw === `${v}++` || incrRaw === `++${v}`) return 1;
  if (incrRaw === `${v}--` || incrRaw === `--${v}`) return -1;
  let m = incrRaw.match(new RegExp(`^${v}\\s*\\+=\\s*(.+)$`));
  if (m) {
    const k = Number(m[1]);
    return Number.isNaN(k) ? null : k;
  }
  m = incrRaw.match(new RegExp(`^${v}\\s*-=\\s*(.+)$`));
  if (m) {
    const k = Number(m[1]);
    return Number.isNaN(k) ? null : -k;
  }
  m = incrRaw.match(new RegExp(`^${v}\\s*=\\s*${v}\\s*\\+\\s*(.+)$`));
  if (m) {
    const k = Number(m[1]);
    return Number.isNaN(k) ? null : k;
  }
  m = incrRaw.match(new RegExp(`^${v}\\s*=\\s*${v}\\s*-\\s*(.+)$`));
  if (m) {
    const k = Number(m[1]);
    return Number.isNaN(k) ? null : -k;
  }
  return null;
}

function tryRange(initRaw, condRaw, incrRaw) {
  const im = initRaw.match(/^(?:[A-Za-z_][\w]*\s+)?([A-Za-z_]\w*)\s*=\s*(.+)$/);
  if (!im) return null;
  const v = im[1],
    start = translateExpr(im[2]).trim();
  const cm = condRaw.match(/^([A-Za-z_]\w*)\s*(<=|<|>=|>)\s*(.+)$/);
  if (!cm || cm[1] !== v) return null;
  const op = cm[2],
    bound = translateExpr(cm[3]).trim();
  const step = parseIncr(incrRaw, v);
  if (step === null || step === 0) return null;
  let stop;
  if (step > 0) {
    if (op === "<") stop = bound;
    else if (op === "<=") stop = incLiteral(bound, 1);
    else return null;
  } else {
    if (op === ">") stop = bound;
    else if (op === ">=") stop = incLiteral(bound, -1);
    else return null;
  }
  let range;
  if (step === 1) {
    range = start === "0" ? `range(${stop})` : `range(${start}, ${stop})`;
  } else {
    range = `range(${start}, ${stop}, ${step})`;
  }
  return { var: v, range };
}

function forToPython(inside) {
  const parts = splitTopLevel(inside, ";");
  const initRaw = (parts[0] || "").trim();
  const condRaw = (parts[1] || "").trim();
  const incrRaw = (parts[2] || "").trim();
  const rng = tryRange(initRaw, condRaw, incrRaw);
  if (rng) return { lines: [`for ${rng.var} in ${rng.range}:`], trailer: [] };
  // fallback: init statement + while loop + trailing increment
  const lines = [];
  if (initRaw) lines.push(...translateStatement(initRaw));
  lines.push(`while ${condRaw ? translateExpr(condRaw) : "True"}:`);
  const trailer = incrRaw ? translateStatement(incrRaw) : [];
  return { lines, trailer };
}

function paramName(p) {
  p = p.trim();
  if (!p || p === "void") return "";
  const m = p.match(/([A-Za-z_]\w*)\s*(\[\s*\])?\s*$/);
  return m ? m[1] : "";
}

function translateHeader(text) {
  text = text.trim();
  if (/^else\s+if\b/.test(text))
    return {
      lines: [`elif ${translateExpr(parenContent(text))}:`],
      transparent: false,
      trailer: [],
    };
  if (/^else\b/.test(text))
    return { lines: ["else:"], transparent: false, trailer: [] };
  if (/^if\b/.test(text))
    return {
      lines: [`if ${translateExpr(parenContent(text))}:`],
      transparent: false,
      trailer: [],
    };
  if (/^while\b/.test(text))
    return {
      lines: [`while ${translateExpr(parenContent(text))}:`],
      transparent: false,
      trailer: [],
    };
  if (/^for\b/.test(text)) {
    const f = forToPython(parenContent(text));
    return { lines: f.lines, transparent: false, trailer: f.trailer };
  }
  if (/^do\b/.test(text))
    return {
      lines: ["while True:  # was do-while; check the exit condition"],
      transparent: false,
      trailer: [],
    };
  if (/^switch\b/.test(text))
    return {
      lines: [
        `# unsupported: switch (${translateExpr(parenContent(text))})`,
        "if True:",
      ],
      transparent: false,
      trailer: [],
    };
  const fm = text.match(/^[A-Za-z_][\w\s\*]*?\b([A-Za-z_]\w*)\s*\(([^()]*)\)$/);
  /*
   *C function-definition header, pulls out the function’s name and its parameter list
   i.e fm[1],fm[2]
   */
  if (fm) {
    const name = fm[1];
    if (name === "main") return { lines: [], transparent: true, trailer: [] };
    const ps = splitTopLevel(fm[2], ",").map(paramName).filter(Boolean);
    return {
      lines: [`def ${name}(${ps.join(", ")}):`],
      transparent: false,
      trailer: [],
    };
  }
  return {
    lines: [`# unsupported block header: ${text}`, "if True:"],
    transparent: false,
    trailer: [],
  };
}

function declToPython(rest) {
  const out = [];
  for (let d of splitTopLevel(rest, ",")) {
    d = d.replace(/\*/g, "").trim();
    if (!d) continue;
    const am = d.match(/^([A-Za-z_]\w*)\s*\[\s*([^\]]*)\s*\]\s*(?:=\s*(.+))?$/);
    if (am) {
      if (am[3]) out.push(`${am[1]} = ${translateExpr(am[3])}`);
      else if (am[2].trim())
        out.push(`${am[1]} = [0] * ${translateExpr(am[2])}`);
      else out.push(`${am[1]} = []`);
      continue;
    }
    const em = d.match(/^([A-Za-z_]\w*)\s*=\s*(.+)$/);
    if (em) {
      out.push(`${em[1]} = ${translateExpr(em[2])}`);
      continue;
    }
    const nm = d.match(/^([A-Za-z_]\w*)$/);
    if (nm) {
      out.push(`${nm[1]} = 0`);
      continue;
    }
    out.push(`# ${d}`);
  }
  return out;
}

function printfToPython(text) {
  const args = splitTopLevel(parenContent(text), ",");
  if (!args.length || !args[0].trim()) return ["print()"];
  const fmt = args[0].trim();
  const rest = args.slice(1).map((a) => translateExpr(a.trim()));
  if (!(fmt.startsWith('"') && fmt.endsWith('"')))
    return [`print(${[fmt, ...rest].join(", ")})`];
  const inner = fmt.slice(1, -1);
  let body = "",
    ai = 0,
    used = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "\\") {
      body += ch + (inner[i + 1] || "");
      i++;
      continue;
    }
    if (ch === "{") {
      body += "{{";
      continue;
    }
    if (ch === "}") {
      body += "}}";
      continue;
    }
    if (ch === "%") {
      if (inner[i + 1] === "%") {
        body += "%";
        i++;
        continue;
      }
      let j = i + 1;
      while (j < inner.length && /[-+ 0#]/.test(inner[j])) j++;
      while (j < inner.length && /[0-9*]/.test(inner[j])) j++;
      if (inner[j] === ".") {
        j++;
        while (j < inner.length && /[0-9*]/.test(inner[j])) j++;
      }
      while (j < inner.length && /[hlLqjzt]/.test(inner[j])) j++;
      const arg = rest[ai] !== undefined ? rest[ai] : "";
      ai++;
      used = true;
      body += "{" + arg + "}";
      i = j;
      continue;
    }
    body += ch;
  }
  if (body.endsWith("\\n")) body = body.slice(0, -2);
  const single = body.match(/^\{([^{}]*)\}$/);
  if (single) return [`print(${single[1]})`];
  if (!used) return [`print("${body}")`];
  return [`print(f"${body}")`];
}

function scanfToPython(text) {
  const args = splitTopLevel(parenContent(text), ",");
  if (args.length < 2) return [`# ${text}`];
  const fmt = args[0].trim();
  const vars = args.slice(1).map((a) => a.replace(/&/g, "").trim());
  const specs = fmt.match(/%[a-zA-Z]+/g) || [];
  const conv = (s) =>
    /[fge]/.test(s) ? "float" : /[diul]/.test(s) ? "int" : "str";
  if (vars.length === 1) {
    const t = conv(specs[0] || "%d");
    return [
      t === "str" ? `${vars[0]} = input()` : `${vars[0]} = ${t}(input())`,
    ];
  }
  const types = vars.map((_, k) => conv(specs[k] || "%d"));
  if (types.every((t) => t === "int"))
    return [`${vars.join(", ")} = map(int, input().split())`];
  const lines = ["_in = input().split()"];
  vars.forEach((v, k) => {
    const t = types[k];
    lines.push(`${v} = ${t === "str" ? `_in[${k}]` : `${t}(_in[${k}])`}`);
  });
  return lines;
}

function translateStatement(text) {
  text = text.trim();
  if (!text) return [];
  if (/^printf\b/.test(text)) return printfToPython(text);
  if (/^puts\b/.test(text))
    return [`print(${translateExpr(parenContent(text))})`];
  if (/^scanf\b/.test(text)) return scanfToPython(text);
  if (/^return\b/.test(text)) {
    const a = text.replace(/^return\b/, "").trim();
    return [a ? `return ${translateExpr(a)}` : "return"];
  }
  if (text === "break") return ["break"];
  if (text === "continue") return ["continue"];
  const inc = text.match(/^(\+\+|--)?\s*([A-Za-z_]\w*)\s*(\+\+|--)?$/);
  if (inc && (inc[1] || inc[3])) {
    const op = inc[1] || inc[3];
    return [`${inc[2]} ${op === "++" ? "+=" : "-="} 1`];
  }
  const dm = text.match(
    /^(?:const\s+)?(?:unsigned\s+|signed\s+)?(?:static\s+)?(?:int|long\s+long|long|short|float|double|char|bool|size_t|void)\b([\s\S]*)$/,
  );
  if (dm) return declToPython(dm[1].trim());
  return [translateExpr(text)];
}

function tokenize(src) {
  const events = [];
  let buf = "",
    paren = 0,
    i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (c === '"' || c === "'") {
      const q = c;
      buf += c;
      i++;
      while (i < n) {
        buf += src[i];
        if (src[i] === "\\") {
          buf += src[i + 1] || "";
          i += 2;
          continue;
        }
        if (src[i] === q) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (c === "(") {
      paren++;
      buf += c;
      i++;
      continue;
    }
    if (c === ")") {
      paren = Math.max(0, paren - 1);
      buf += c;
      i++;
      continue;
    }
    if (c === "{" && paren === 0) {
      const t = buf.trim();
      const isBlock =
        t === "" ||
        /\)\s*$/.test(t) ||
        /\belse\s*$/.test(t) ||
        /\bdo\s*$/.test(t);
      if (isBlock) {
        if (t) events.push({ type: "stmt", text: t });
        buf = "";
        events.push({ type: "open" });
        i++;
        continue;
      }
      buf += c;
      i++;
      continue;
    }
    if (c === "}" && paren === 0) {
      const t = buf.trim();
      if (t) events.push({ type: "stmt", text: t });
      buf = "";
      events.push({ type: "close" });
      i++;
      continue;
    }
    if (c === ";" && paren === 0) {
      const t = buf.trim();
      if (t) events.push({ type: "stmt", text: t });
      buf = "";
      i++;
      continue;
    }
    buf += c;
    i++;
  }
  const t = buf.trim();
  if (t) events.push({ type: "stmt", text: t });
  return events;
}

/**
 * Translate a subset of C source into Python.
 * The core trick: each `{` pushes an indent level, each `}` pops one,
 * so C's braces become Python's indentation.
 */
export function transpile(src) {
  try {
    const s = stripPreprocessor(stripComments(src));
    const events = tokenize(s);
    const out = [];
    const levels = []; // one entry per open brace
    let pendingTransparent = false; // upcoming block is main() -> no indent
    let pendingTrailer = []; // lines to emit right before the matching `}`
    const indent = () => levels.filter((l) => !l.transparent).length;
    const pad = () => "    ".repeat(indent());
    for (let k = 0; k < events.length; k++) {
      const ev = events[k];
      if (ev.type === "open") {
        levels.push({
          transparent: pendingTransparent,
          trailer: pendingTrailer,
        });
        pendingTransparent = false;
        pendingTrailer = [];
        if (events[k + 1] && events[k + 1].type === "close")
          out.push(pad() + "pass");
        continue;
      }
      if (ev.type === "close") {
        const lvl = levels[levels.length - 1];
        if (lvl && lvl.trailer && lvl.trailer.length)
          for (const ln of lvl.trailer) out.push(pad() + ln);
        levels.pop();
        continue;
      }
      const isHeader = events[k + 1] && events[k + 1].type === "open";
      if (isHeader) {
        const h = translateHeader(ev.text);
        pendingTransparent = h.transparent;
        pendingTrailer = h.trailer || [];
        for (const ln of h.lines) out.push(pad() + ln);
      } else {
        let lines = translateStatement(ev.text).filter((ln) => ln !== "");
        if (indent() === 0)
          lines = lines.filter((ln) => !/^return(\b|$)/.test(ln)); // drop main's return
        for (const ln of lines) out.push(pad() + ln);
      }
    }
    const text = out.join("\n").replace(/[ \t]+$/gm, "");
    return (text.trim() ? text : "# (nothing to translate)") + "\n";
  } catch (err) {
    return "# transpile error: " + err.message + "\n";
  }
}
