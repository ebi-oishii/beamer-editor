/**
 * 生ブロックを standalone 文書として組み立てる(#81)。TeX 文字列の生成だけで、プロセスは起動しない。
 */

/** beamer 専用で standalone では未定義になる前置き(テーマ・色・テンプレート・ロゴ)。行単位で落とす。 */
const BEAMER_ONLY_LINE =
  /^\s*\\(usetheme|usecolortheme|usefonttheme|useinnertheme|useoutertheme|setbeamercolor\*?|setbeamerfont\*?|setbeamertemplate|setbeamercovered|setbeamersize|logo|usebackgroundtemplate|titlegraphic|institute|beamertemplatenavigationsymbolsempty)\b/;

/** `\usepackage{templates/corporate/beamerthemecorporate}` のようなテーマ .sty のファイル名。 */
const BEAMER_THEME_STY = /^beamer(?:color|font|inner|outer)?theme/i;
const USE_PACKAGE_LINE =
  /^(\s*\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{)([^}]*)(\}.*)$/;

// The copied preamble can register diagnostic-only refcount hooks directly or
// through a local .sty. Let LaTeX tokenize the hook before deciding whether it
// is safe to omit. `\AtBeginDocument` delegates to `\AddToHook`, so wrapping
// the latter covers both registration APIs without source-level matching (and
// its comment/file-location differences). All other hooks remain registered
// and reach the early reference guard.
const FRAGMENT_REFERENCE_LOG_FILTER = String.raw`\ExplSyntaxOn
\NewCommandCopy \deckPreviewOriginalAddToHook \AddToHook
\regex_const:Nn \c_deck_preview_reference_log_regex
  {
    \A \s* \c{ifnum} \s*
    (?:
      (?: \c{getrefnumber} | \c{getpagerefnumber} )
        \s* \cB\{ \c[LODU] [-A-Za-z0-9:._]+ \cE\} \s* \cO [<=>] \s* \cO [-+]? \cO [0-9]+
      |
      \cO [-+]? \cO [0-9]+ \s* \cO [<=>] \s*
        (?: \c{getrefnumber} | \c{getpagerefnumber} )
        \s* \cB\{ \c[LODU] [-A-Za-z0-9:._]+ \cE\}
    )
    \s* (?: \c{relax} \s* )?
    \c{typeout} \s* \cB\{ \c[LOS] [-\ A-Za-z0-9.,:!?]* \cE\} \s*
    (?: \c{else} \s* \c{typeout} \s* \cB\{ \c[LOS] [-\ A-Za-z0-9.,:!?]* \cE\} \s* )?
    \c{fi} \s* \Z
  }
\cs_new_protected:Npn \deck_preview_forward_hook:nnn #1#2#3
  {
    \IfNoValueTF {#2}
      { \deckPreviewOriginalAddToHook{#1}{#3} }
      { \deckPreviewOriginalAddToHook{#1}[#2]{#3} }
  }
\NewDocumentCommand \deckPreviewRegisterHook { m o +m }
  {
    \str_if_eq:nnTF {#1} {begindocument}
      {
        \regex_match:NnTF \c_deck_preview_reference_log_regex {#3}
          { }
          { \deck_preview_forward_hook:nnn {#1} {#2} {#3} }
      }
      { \deck_preview_forward_hook:nnn {#1} {#2} {#3} }
  }
\cs_set_eq:NN \AddToHook \deckPreviewRegisterHook
\ExplSyntaxOff`;

const RESTORE_ADD_TO_HOOK = String.raw`\ExplSyntaxOn
\cs_if_eq:NNT \AddToHook \deckPreviewRegisterHook
  { \cs_set_eq:NN \AddToHook \deckPreviewOriginalAddToHook }
\ExplSyntaxOff`;

function isBeamerThemePackage(name: string): boolean {
  const base = name.replaceAll("\\", "/").split("/").pop() ?? name;
  return BEAMER_THEME_STY.test(base);
}

/**
 * standalone では未定義になる beamer 専用の行と、テーマ .sty の `\\usepackage` を除く。
 * 同じ行に tikz などが混ざっていれば、テーマだけ落として残す。
 */
function keepPreambleLine(line: string): string | null {
  if (BEAMER_ONLY_LINE.test(line)) return null;
  const match = line.match(USE_PACKAGE_LINE);
  if (!match) return line;
  const original = (match[2] ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  const kept = original.filter((name) => !isBeamerThemePackage(name));
  if (kept.length === 0) return null;
  if (kept.length === original.length) return line;
  return `${match[1]}${kept.join(",")}${match[3]}`;
}

/**
 * standalone(preview)の文書。beamer やツール管理プリアンブルが読み込むパッケージのうち生ブロックが
 * 頼りがちなもの(amsmath / amssymb / graphicx / xcolor / booktabs)と、beamer 既定のサンセリフ本文を前置し、
 * その後に preamble-extra とマクロ定義(beamer 専用の行は除く)、最後に生ブロック本文を置く。
 */
export type FragmentMode = "raw" | "figure" | "inline-math" | "display-math";

const REQUIRE_FULL_DECK =
  "\\PackageError{beamer-editor}{A document reference or counter requires the full deck}{Open PDF confirmation to view this expression.}";

// Register before the copied preamble can expand a label lookup or save an
// alias to it. An edef preserves the protected guard until the value is used.
const FRAGMENT_REFERENCE_GUARDS = [
  "\\makeatletter",
  `\\protected\\def\\deckPreviewReferenceRequired{${REQUIRE_FULL_DECK}}`,
  "\\def\\deckPreviewGuardReferences{%",
  ...[
    "getrefnumber",
    "getpagerefnumber",
    "getrefbykeydefault",
    "IfRefUndefinedExpandable",
    "IfRefUndefinedBabel",
  ].map((command) => `\\let\\${command}\\deckPreviewReferenceRequired`),
  "}",
  "\\@ifpackageloaded{refcount}{\\deckPreviewGuardReferences}{%",
  "\\AddToHook{package/refcount/after}{\\deckPreviewGuardReferences}%",
  "}",
  "\\makeatother",
].join("\n");

// The copied preamble may define its own counters. Scope the formatting
// guards to the formula so the standalone document can still ship its page.
const MATH_COUNTER_GUARDS = [
  "\\begingroup",
  "\\makeatletter",
  `\\def\\deckPreviewCounterRequired{${REQUIRE_FULL_DECK}}`,
  ...[
    "arabic",
    "roman",
    "Roman",
    "alph",
    "Alph",
    "fnsymbol",
    "value",
    "@arabic",
    "@roman",
    "@Roman",
    "@alph",
    "@Alph",
    "@fnsymbol",
  ].map((command) => `\\let\\${command}\\deckPreviewCounterRequired`),
  "\\let\\deckPreviewSavedElt\\@elt",
  "\\def\\@elt#1{\\expandafter\\let\\csname the#1\\endcsname\\deckPreviewCounterRequired}",
  "\\cl@@ckpt",
  "\\let\\@elt\\deckPreviewSavedElt",
  "\\makeatother",
];

function fragmentBody(body: string, mode: FragmentMode): string {
  const tex = body.trim();
  switch (mode) {
    case "inline-math":
      return [
        ...MATH_COUNTER_GUARDS,
        "\\newsavebox{\\deckPreviewMathBox}",
        `\\sbox{\\deckPreviewMathBox}{\\(${tex}\n\\)}`,
        "\\special{pdf:docinfo << /Subject (DeckEditorInlineMath " +
          "\\number\\wd\\deckPreviewMathBox\\space\\number\\ht\\deckPreviewMathBox\\space" +
          "\\number\\dp\\deckPreviewMathBox) >>}",
        "\\noindent\\usebox{\\deckPreviewMathBox}",
        "\\endgroup",
      ].join("\n");
    case "display-math":
      return [...MATH_COUNTER_GUARDS, `\\noindent\\(\\displaystyle ${tex}\n\\)`, "\\endgroup"].join(
        "\n",
      );
    case "figure":
      return `\\begin{varwidth}{\\maxdimen}\n${tex}\n\\end{varwidth}`;
    default:
      return tex;
  }
}

export function buildFragmentDocument(
  body: string,
  preamble: string,
  mode: FragmentMode = "raw",
): string {
  const kept = preamble
    .split(/\r?\n/)
    .map(keepPreambleLine)
    .filter((line): line is string => line !== null)
    .join("\n")
    .trim();
  const needsTikz =
    /\\begin\s*\{tikzpicture\}/.test(body) &&
    ![...kept.matchAll(PACKAGES)].some((match) =>
      match[1]?.split(",").some((name) => name.trim() === "tikz"),
    );
  return [
    `\\documentclass[${mode === "inline-math" ? "10pt," : ""}preview,border=${mode === "raw" ? "2pt" : "0pt"}]{standalone}`,
    FRAGMENT_REFERENCE_LOG_FILTER,
    FRAGMENT_REFERENCE_GUARDS,
    "\\usepackage{amsmath,amssymb,graphicx,xcolor,booktabs,varwidth}",
    "\\renewcommand{\\familydefault}{\\sfdefault}",
    kept,
    needsTikz ? "\\usepackage{tikz}" : "",
    RESTORE_ADD_TO_HOOK,
    "\\begin{document}",
    fragmentBody(body, mode),
    "\\end{document}",
    "",
  ]
    .filter((line, index, all) => line !== "" || index === all.length - 1)
    .join("\n");
}

/**
 * standalone 文書の組み立て方の版。buildFragmentDocument の前置きを変えたら上げる。
 * 画像キャッシュの置き場に入り、古い組み立て方で作った PDF を使い続けない。
 */
export const FRAGMENT_DOCUMENT_VERSION = 13;

const FILE_ARGUMENT =
  /\\(?:includegraphics|includepdf|includesvg|includestandalone|input|include|InputIfFileExists|lstinputlisting|verbatiminput|pgfplotstableread)\s*(?:\[[^\]]*\])?\s*\{([^{}]*)\}/g;
const PLOT_TABLE = /\\addplot\s*(?:\[[^\]]*\])?\s*table\s*(?:\[[^\]]*\])?\s*\{([^{}]*)\}/g;
const PACKAGES = /\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{([^{}]*)\}/g;

/**
 * 生ブロック(と前置き)が参照する外部ファイルの候補(原文のまま、出現順、重複なし)。
 * 画像・入力ファイル・データ表・ローカルの .sty を拾う。実在するか・拡張子の補完は呼び出し側が決める。
 * コメントの中は見ない。中身がファイル名に見えないもの(改行や `\\` を含む、`\\addplot table {…}` の
 * インラインデータなど)は拾わない。
 */
/** 行コメント(`\\%` は残す)を除く。 */
function withoutComments(tex: string): string {
  return tex.replace(/(^|[^\\])%[^\n]*/g, "$1");
}

export function fragmentDependencies(tex: string): string[] {
  const code = withoutComments(tex);
  const hits: { index: number; name: string }[] = [];
  const collect = (pattern: RegExp, expand: (value: string) => string[]) => {
    for (const match of code.matchAll(pattern)) {
      for (const name of expand(match[1] ?? "")) hits.push({ index: match.index ?? 0, name });
    }
  };
  collect(FILE_ARGUMENT, (value) => [value.trim()]);
  collect(PLOT_TABLE, (value) => [value.trim()]);
  collect(PACKAGES, (value) =>
    value
      .split(",")
      .map((name) => name.trim())
      .filter((name) => name !== "")
      .map((name) => `${name}.sty`),
  );
  hits.sort((a, b) => a.index - b.index);
  const found = new Set<string>();
  for (const { name } of hits) if (name !== "" && !/[\\\n%]/.test(name)) found.add(name);
  return [...found];
}
