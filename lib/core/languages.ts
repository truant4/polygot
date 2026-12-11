/**
 * The language catalog — ONE source of truth.
 *
 * The UI dropdowns, the /api/languages route, and the syntax highlighter all
 * read from here. Add a language once and it appears everywhere; whether a
 * *conversion* is actually available is decided separately by the registry
 * (does a frontend and/or backend exist for it?).
 *
 * `LanguageSpec` is also exactly what the simple highlighter needs (keywords,
 * how comments and strings are written) — and what a frontend's lexer will
 * reference. Keep these filled in as you add languages.
 */
export type Category = "static" | "dynamic" | "functional";

export interface LanguageSpec {
  id: string;
  label: string;
  category: Category;
  keywords: string[];
  /** e.g. "//" or "#" or "--". */
  lineComment?: string;
  /** e.g. ["/*", "*​/"]. */
  blockComment?: [string, string];
  /** Quote characters that open/close string literals. */
  stringDelims: string[];
}

const C_FAMILY_KW = [
  "if", "else", "for", "while", "do", "switch", "case", "default", "break",
  "continue", "return", "goto", "sizeof", "typedef", "struct", "union", "enum",
  "const", "static", "void", "int", "char", "float", "double", "long", "short",
  "unsigned", "signed", "bool",
];

/**
 * The catalog. Only `c` (source) and `python` (target) have full specs today;
 * the rest are seeded so they show up in the picker and so the highlighter can
 * start coloring them. Fill in keyword lists as you build each frontend/backend.
 */
export const LANGUAGES: Record<string, LanguageSpec> = {
  // ---- statically typed -------------------------------------------------
  c: {
    id: "c",
    label: "C",
    category: "static",
    keywords: C_FAMILY_KW,
    lineComment: "//",
    blockComment: ["/*", "*/"],
    stringDelims: ['"', "'"],
  },
  rust: {
    id: "rust",
    label: "Rust",
    category: "static",
    keywords: ["fn", "let", "mut", "if", "else", "match", "for", "while", "loop", "return", "struct", "enum", "impl", "trait", "pub", "use", "mod"],
    lineComment: "//",
    blockComment: ["/*", "*/"],
    stringDelims: ['"'],
  },
  zig: {
    id: "zig",
    label: "Zig",
    category: "static",
    keywords: ["fn", "const", "var", "if", "else", "while", "for", "switch", "return", "pub", "struct", "enum", "try", "comptime"],
    lineComment: "//",
    stringDelims: ['"'],
  },
  odin: {
    id: "odin",
    label: "Odin",
    category: "static",
    keywords: ["proc", "if", "else", "for", "switch", "return", "struct", "enum", "import", "package", "defer"],
    lineComment: "//",
    blockComment: ["/*", "*/"],
    stringDelims: ['"'],
  },
  ada: {
    id: "ada",
    label: "Ada",
    category: "static",
    keywords: ["procedure", "function", "begin", "end", "if", "then", "else", "elsif", "loop", "for", "while", "return", "is", "declare", "type"],
    lineComment: "--",
    stringDelims: ['"'],
  },
  php: {
    id: "php",
    label: "PHP",
    category: "static",
    keywords: ["function", "if", "else", "elseif", "foreach", "for", "while", "return", "echo", "class", "public", "private", "new", "use"],
    lineComment: "//",
    blockComment: ["/*", "*/"],
    stringDelims: ['"', "'"],
  },
  typescript: {
    id: "typescript",
    label: "TypeScript",
    category: "static",
    keywords: ["function", "const", "let", "var", "if", "else", "for", "while", "return", "class", "interface", "type", "import", "export", "new"],
    lineComment: "//",
    blockComment: ["/*", "*/"],
    stringDelims: ['"', "'", "`"],
  },

  // ---- dynamically typed ------------------------------------------------
  python: {
    id: "python",
    label: "Python",
    category: "dynamic",
    keywords: ["def", "return", "if", "elif", "else", "for", "while", "in", "and", "or", "not", "True", "False", "None", "import", "from", "class", "pass", "break", "continue", "range"],
    lineComment: "#",
    stringDelims: ['"', "'"],
  },
  javascript: {
    id: "javascript",
    label: "JavaScript",
    category: "dynamic",
    keywords: ["function", "const", "let", "var", "if", "else", "for", "while", "return", "class", "new", "import", "export"],
    lineComment: "//",
    blockComment: ["/*", "*/"],
    stringDelims: ['"', "'", "`"],
  },
  ruby: {
    id: "ruby",
    label: "Ruby",
    category: "dynamic",
    keywords: ["def", "end", "if", "elsif", "else", "unless", "while", "until", "for", "in", "do", "return", "class", "module", "then"],
    lineComment: "#",
    stringDelims: ['"', "'"],
  },
  lua: {
    id: "lua",
    label: "Lua",
    category: "dynamic",
    keywords: ["function", "local", "if", "then", "else", "elseif", "end", "for", "while", "do", "return", "nil", "true", "false", "and", "or", "not"],
    lineComment: "--",
    stringDelims: ['"', "'"],
  },
  csharp: {
    id: "csharp",
    label: "C#",
    category: "dynamic",
    keywords: ["class", "public", "private", "static", "void", "int", "string", "var", "if", "else", "for", "foreach", "while", "return", "new", "using", "namespace"],
    lineComment: "//",
    blockComment: ["/*", "*/"],
    stringDelims: ['"'],
  },

  // ---- functional -------------------------------------------------------
  ocaml: {
    id: "ocaml",
    label: "OCaml",
    category: "functional",
    keywords: ["let", "rec", "in", "match", "with", "if", "then", "else", "fun", "function", "type", "module", "begin", "end"],
    blockComment: ["(*", "*)"],
    stringDelims: ['"'],
  },
  haskell: {
    id: "haskell",
    label: "Haskell",
    category: "functional",
    keywords: ["let", "in", "where", "case", "of", "if", "then", "else", "do", "module", "import", "data", "type", "class", "instance"],
    lineComment: "--",
    blockComment: ["{-", "-}"],
    stringDelims: ['"'],
  },
  clojure: {
    id: "clojure",
    label: "Clojure",
    category: "functional",
    keywords: ["def", "defn", "let", "fn", "if", "when", "cond", "do", "loop", "recur", "ns", "require"],
    lineComment: ";",
    stringDelims: ['"'],
  },
};

export const getSpec = (id: string): LanguageSpec | undefined => LANGUAGES[id];
