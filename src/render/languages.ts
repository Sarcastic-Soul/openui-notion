// Code block languages: Notion accepts a fixed list, so common aliases are mapped onto it.
const NOTION_LANGUAGES = new Set(
  "abap abc agda arduino assembly bash basic bnf c c# c++ clojure coffeescript coq css dart dhall diff docker ebnf elixir elm erlang f# flow fortran gherkin glsl go graphql groovy haskell hcl html idris java javascript json julia kotlin latex less lisp livescript lua makefile markdown markup matlab mathematica mermaid nix objective-c ocaml pascal perl php powershell prolog protobuf purescript python r racket reason ruby rust sass scala scheme scss shell smalltalk solidity sql swift toml typescript verilog vhdl webassembly xml yaml"
    .split(" ")
    .concat(["plain text", "ascii art", "llvm ir", "notion formula", "vb.net", "visual basic", "java/c/c++/c#"]),
);

const ALIASES: Record<string, string> = {
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  ts: "typescript",
  tsx: "typescript",
  py: "python",
  rb: "ruby",
  rs: "rust",
  sh: "shell",
  zsh: "shell",
  console: "shell",
  shellscript: "shell",
  yml: "yaml",
  md: "markdown",
  cs: "c#",
  csharp: "c#",
  cpp: "c++",
  "objective c": "objective-c",
  objc: "objective-c",
  kt: "kotlin",
  dockerfile: "docker",
  tf: "hcl",
  terraform: "hcl",
  ps1: "powershell",
  text: "plain text",
  txt: "plain text",
  plaintext: "plain text",
  "": "plain text",
  "openui-lang": "plain text",
  openui: "plain text",
  vb: "visual basic",
  proto: "protobuf",
  gql: "graphql",
  htm: "html",
  svg: "xml",
  postgres: "sql",
  postgresql: "sql",
  mysql: "sql",
};

export function codeLanguage(language: unknown): string {
  const l = String(language ?? "").trim().toLowerCase();
  if (NOTION_LANGUAGES.has(l)) return l;
  return ALIASES[l] ?? "plain text";
}
