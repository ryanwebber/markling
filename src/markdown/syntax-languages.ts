/**
 * Which languages we highlight, and how each one is loaded.
 *
 * Pure data plus one lookup function, with no DOM and no highlight.js import at module
 * scope — that's what lets the interesting part (fence name → canonical language) be
 * tested in node, and what keeps this file free to import from anywhere.
 *
 * ## Why a table rather than `highlight.js/lib/common`
 *
 * `lib/common` bundles 38 languages with static `require`s, so importing it pulls all of
 * them — 416 kB raw for the full set — into one chunk whether a document uses them or not.
 * A table of `() => import(...)` thunks lets the bundler split per language, and each one
 * is small: measured gzip, `json` 0.9 kB, `rust` 2.0 kB, `python` 2.7 kB, `javascript`
 * 5.6 kB, `swift` 6.9 kB.
 *
 * So a document with one ```rust fence loads the core plus 2 kB, not a syntax dictionary.
 * That's the same reasoning as the lazy `import("mermaid")` in `plugins/mermaid.ts`, and
 * it's what makes a generous language list affordable: breadth costs disk, not startup.
 *
 * The import specifiers must stay **literal strings**. A computed specifier
 * (`import(\`highlight.js/lib/languages/${name}\`)`) defeats static analysis, and the
 * bundler's only safe response is to include every file the pattern could match — which
 * is the 416 kB we're avoiding.
 */

/**
 * A highlight.js language definition module.
 *
 * Typed structurally rather than imported from highlight.js, matching how `MermaidApi` and
 * `Sanitizer` are declared: it documents the slice we depend on and keeps this file
 * importable in node without resolving the package's subpath types.
 */
export interface LanguageModule {
  default: unknown;
}

type Loader = () => Promise<LanguageModule>;

/**
 * Canonical language name → loader.
 *
 * Deliberately broad. The requirement is that major languages work without the user
 * installing anything, and since nothing here loads until a document actually contains
 * the fence, the list's length costs a few kB of build output rather than any startup
 * time. Adding a language is one line.
 *
 * Names are highlight.js's canonical ones, which is what `registerLanguage` expects.
 * Spellings a *writer* would use — `js`, `sh`, `c++` — are aliases, handled below.
 */
export const LANGUAGES: Readonly<Record<string, Loader>> = {
  // Web and scripting
  javascript: () => import("highlight.js/lib/languages/javascript"),
  typescript: () => import("highlight.js/lib/languages/typescript"),
  xml: () => import("highlight.js/lib/languages/xml"),
  css: () => import("highlight.js/lib/languages/css"),
  scss: () => import("highlight.js/lib/languages/scss"),
  less: () => import("highlight.js/lib/languages/less"),
  python: () => import("highlight.js/lib/languages/python"),
  ruby: () => import("highlight.js/lib/languages/ruby"),
  php: () => import("highlight.js/lib/languages/php"),
  perl: () => import("highlight.js/lib/languages/perl"),
  lua: () => import("highlight.js/lib/languages/lua"),

  // Systems
  rust: () => import("highlight.js/lib/languages/rust"),
  go: () => import("highlight.js/lib/languages/go"),
  c: () => import("highlight.js/lib/languages/c"),
  cpp: () => import("highlight.js/lib/languages/cpp"),
  csharp: () => import("highlight.js/lib/languages/csharp"),
  java: () => import("highlight.js/lib/languages/java"),
  kotlin: () => import("highlight.js/lib/languages/kotlin"),
  scala: () => import("highlight.js/lib/languages/scala"),
  swift: () => import("highlight.js/lib/languages/swift"),
  objectivec: () => import("highlight.js/lib/languages/objectivec"),
  dart: () => import("highlight.js/lib/languages/dart"),

  // Functional
  haskell: () => import("highlight.js/lib/languages/haskell"),
  elixir: () => import("highlight.js/lib/languages/elixir"),
  erlang: () => import("highlight.js/lib/languages/erlang"),
  clojure: () => import("highlight.js/lib/languages/clojure"),
  ocaml: () => import("highlight.js/lib/languages/ocaml"),
  fsharp: () => import("highlight.js/lib/languages/fsharp"),

  // Shells. `bash` and `shell` are distinct in highlight.js: the first highlights script
  // syntax, the second a session transcript with prompts.
  bash: () => import("highlight.js/lib/languages/bash"),
  shell: () => import("highlight.js/lib/languages/shell"),
  powershell: () => import("highlight.js/lib/languages/powershell"),

  // Data and config — the most common fences in a notes folder, and the cheapest.
  json: () => import("highlight.js/lib/languages/json"),
  yaml: () => import("highlight.js/lib/languages/yaml"),
  ini: () => import("highlight.js/lib/languages/ini"),
  sql: () => import("highlight.js/lib/languages/sql"),
  graphql: () => import("highlight.js/lib/languages/graphql"),
  protobuf: () => import("highlight.js/lib/languages/protobuf"),

  // Tooling and prose
  diff: () => import("highlight.js/lib/languages/diff"),
  dockerfile: () => import("highlight.js/lib/languages/dockerfile"),
  makefile: () => import("highlight.js/lib/languages/makefile"),
  nix: () => import("highlight.js/lib/languages/nix"),
  markdown: () => import("highlight.js/lib/languages/markdown"),
  r: () => import("highlight.js/lib/languages/r"),
  matlab: () => import("highlight.js/lib/languages/matlab"),
  plaintext: () => import("highlight.js/lib/languages/plaintext"),
};

/**
 * Fence spelling → canonical name.
 *
 * Needed because highlight.js registers a language's aliases only *after* that language
 * is loaded — and we have to know which file to load before we can load it. Resolving the
 * alias ourselves is what breaks that circularity, so ```sh maps to `bash` without first
 * loading all 44 languages to ask each one what it answers to.
 *
 * Taken from the `aliases` arrays in the language files themselves rather than invented,
 * so a writer's habitual spelling works. Only the entries that differ from the canonical
 * name are listed; an exact canonical name needs no alias.
 *
 * `toml` maps to `ini` because that's the grammar highlight.js ships for it — there is no
 * separate `toml` file, and a TOML fence highlighted as INI is correct for nearly all of
 * it.
 */
export const ALIASES: Readonly<Record<string, string>> = {
  // JavaScript / TypeScript
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  node: "javascript",
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",

  // Markup
  html: "xml",
  xhtml: "xml",
  svg: "xml",
  rss: "xml",
  atom: "xml",
  plist: "xml",
  xsd: "xml",
  xsl: "xml",

  // Scripting
  py: "python",
  python3: "python",
  ipython: "python",
  rb: "ruby",
  gemspec: "ruby",
  podspec: "ruby",
  irb: "ruby",
  pl: "perl",
  pm: "perl",

  // Systems
  rs: "rust",
  golang: "go",
  h: "c",
  cc: "cpp",
  "c++": "cpp",
  hpp: "cpp",
  hh: "cpp",
  hxx: "cpp",
  cxx: "cpp",
  "h++": "cpp",
  cs: "csharp",
  "c#": "csharp",
  kt: "kotlin",
  kts: "kotlin",
  ktm: "kotlin",
  ktx: "kotlin",
  jsp: "java",
  objc: "objectivec",
  "obj-c": "objectivec",
  mm: "objectivec",

  // Functional
  hs: "haskell",
  ex: "elixir",
  exs: "elixir",
  erl: "erlang",
  clj: "clojure",
  edn: "clojure",
  ml: "ocaml",
  fs: "fsharp",

  // Shells
  sh: "bash",
  zsh: "bash",
  ksh: "bash",
  console: "shell",
  shellsession: "shell",
  pwsh: "powershell",
  ps1: "powershell",

  // Data and config
  yml: "yaml",
  jsonc: "json",
  json5: "json",
  toml: "ini",
  conf: "ini",
  cfg: "ini",
  gql: "graphql",
  proto: "protobuf",

  // Tooling and prose
  patch: "diff",
  docker: "dockerfile",
  make: "makefile",
  mk: "makefile",
  mak: "makefile",
  nixos: "nix",
  md: "markdown",
  mkd: "markdown",
  mdown: "markdown",
  text: "plaintext",
  txt: "plaintext",
};

/**
 * The canonical language for a fence's info string, or null if we don't highlight it.
 *
 * Null is a perfectly good outcome and the caller treats it as "leave this block alone":
 * an unknown or absent language means the fence still renders as readable monospace on
 * `--mk-color-code-bg`, exactly as it does today. Guessing with highlight.js's
 * `highlightAuto` was the alternative and is worse — it costs every registered grammar
 * being tried against the text, and it gets short blocks confidently wrong.
 *
 * Case-insensitive, because ```JSON and ```Python are things people write.
 */
export function resolveLanguage(fence: string): string | null {
  const name = fence.trim().toLowerCase();
  if (name === "") return null;

  if (name in LANGUAGES) return name;

  const aliased = ALIASES[name];
  // An alias must point at a language we can actually load. Checked rather than trusted so
  // a typo in the table above surfaces as "not highlighted" rather than a failed import at
  // runtime, and so the test below can assert the two tables agree.
  if (aliased !== undefined && aliased in LANGUAGES) return aliased;

  return null;
}
