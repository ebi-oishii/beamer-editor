import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildFragmentDocument, fragmentDependencies } from "../src/fragment.js";
import { compileFragment, type ProcessRunner } from "../src/index.js";

const REFERENCE_LOG_HOOK = String.raw`\AtBeginDocument{\ifnum\getrefnumber{eq:a}>0\relax\typeout{Label available}\fi}`;
const DIRECT_REFERENCE_LOG_HOOK = String.raw`\AddToHook{begindocument}{\ifnum\getrefnumber{eq:a}>0\relax\typeout{Label available}\fi}`;
const LABELED_DIRECT_REFERENCE_LOG_HOOK = String.raw`\AddToHook{begindocument}[reference-log]{\ifnum\getrefnumber{eq:a}>0\relax\typeout{Label available}\fi}`;

describe("buildFragmentDocument", () => {
  it("records dimensions and baseline for inline math and loads TikZ only once", () => {
    const math = buildFragmentDocument("\\phaseFormula", "", "inline-math");
    expect(math).toContain("\\documentclass[10pt,preview,border=0pt]{standalone}");
    expect(math).toContain("\\number\\wd\\deckPreviewMathBox");
    expect(math).toContain("\\number\\ht\\deckPreviewMathBox");
    expect(math).toContain("\\number\\dp\\deckPreviewMathBox");
    const picture = "\\begin{tikzpicture}\\end{tikzpicture}";
    expect(buildFragmentDocument(picture, "")).toContain("\\usepackage{tikz}");
    expect(buildFragmentDocument(picture, "\\usepackage{xcolor, tikz}")).not.toContain(
      "\\usepackage{tikz}",
    );
  });
  it("figure mode removes standalone border and keeps raw mode's 2pt border", () => {
    expect(buildFragmentDocument("x", "")).toContain("border=2pt");
    const figure = buildFragmentDocument("\\begin{tikzpicture}\\end{tikzpicture}", "", "figure");
    expect(figure).toContain("border=0pt");
    expect(figure).toContain("\\usepackage{amsmath,amssymb,graphicx,xcolor,booktabs,varwidth}");
    expect(figure).toContain("\\begin{varwidth}{\\maxdimen}");
  });
  it("standalone の前置きの後に preamble-extra とマクロを置き、本文を document に入れる", () => {
    const doc = buildFragmentDocument(
      "\\begin{tikzpicture}\\draw (0,0);\\end{tikzpicture}",
      "\\usepackage{tikz}\n\\newcommand{\\code}[1]{\\texttt{#1}}",
    );
    expect(doc.startsWith("\\documentclass[preview,border=2pt]{standalone}\n")).toBe(true);
    expect(doc).toContain("\\usepackage{amsmath,amssymb,graphicx,xcolor,booktabs,varwidth}");
    expect(doc).toContain("\\renewcommand{\\familydefault}{\\sfdefault}");
    expect(doc).toContain("\\usepackage{tikz}");
    expect(doc).toContain("\\newcommand{\\code}[1]{\\texttt{#1}}");
    expect(doc).toContain("\\cs_set_eq:NN \\AddToHook \\deckPreviewRegisterHook");
    expect(doc).toContain("\\begin{document}\n\\begin{tikzpicture}\\draw (0,0);\\end{tikzpicture}");
  });

  it("beamer 専用の前置き(テーマ・色・ロゴ)は standalone では未定義になるので落とす", () => {
    const doc = buildFragmentDocument(
      "x",
      [
        "\\usetheme{corporate}",
        "\\setbeamercolor{structure}{fg=blue}",
        "\\logo{\\includegraphics{logo.png}}",
        "\\usepackage{tikz}",
        "\\usebackgroundtemplate{\\includegraphics{bg.png}}",
      ].join("\n"),
    );
    expect(doc).toContain("\\usepackage{tikz}");
    expect(doc).toContain("\\begin{document}");
    expect(doc).not.toContain("usetheme");
    expect(doc).not.toContain("setbeamercolor");
    expect(doc).not.toContain("\\logo");
    expect(doc).not.toContain("usebackgroundtemplate");
  });

  it("テンプレートのテーマ .sty の usepackage は落とす(fixtures/templated.slide.tex の preamble-extra)", () => {
    const tex = readFileSync(
      fileURLToPath(new URL("../../../fixtures/templated.slide.tex", import.meta.url)),
      "utf8",
    );
    const extra = /%% preamble-extra:begin\r?\n([\s\S]*?)\r?\n%% preamble-extra:end/.exec(tex)?.[1];
    expect(extra).toContain("beamerthemecorporate");
    const doc = buildFragmentDocument(
      "\\begin{tikzpicture}\\draw (0,0);\\end{tikzpicture}",
      extra ?? "",
    );
    expect(doc).not.toContain("beamertheme");
    expect(doc).not.toContain("usepackage{templates");
    expect(doc).toContain("\\begin{tikzpicture}\\draw (0,0);\\end{tikzpicture}");
  });

  it("同じ usepackage 行にテーマと他のパッケージが混ざっていればテーマだけ落とす", () => {
    const doc = buildFragmentDocument(
      "x",
      "\\usepackage{tikz,templates/corporate/beamerthemecorporate,xcolor}",
    );
    expect(doc).toContain("\\usepackage{tikz,xcolor}");
    expect(doc).not.toContain("beamertheme");
  });

  it("installs the fragment hook filter before preamble loading and restores the original before document start", () => {
    const preamble = String.raw`\usepackage{reference-log}`;
    const document = buildFragmentDocument("x", preamble);
    const install = document.indexOf(String.raw`\cs_set_eq:NN \AddToHook \deckPreviewRegisterHook`);
    const load = document.indexOf(preamble);
    const restore = document.indexOf(
      String.raw`\cs_set_eq:NN \AddToHook \deckPreviewOriginalAddToHook`,
    );
    const begin = document.indexOf(String.raw`\begin{document}`);
    expect(install).toBeGreaterThan(0);
    expect(load).toBeGreaterThan(install);
    expect(restore).toBeGreaterThan(load);
    expect(begin).toBeGreaterThan(restore);
  });
});

describe("figure fragment integration", () => {
  it.runIf(process.env.TECTONIC_INTEGRATION === "1")(
    "rejects the final PDF when an inline macro expands to an unresolved reference",
    async () => {
      const document = buildFragmentDocument(
        String.raw`\showEqA`,
        String.raw`\newcommand{\showEqA}{\eqref{eq:a}}`,
        "inline-math",
      );
      await expect(compileFragment({ document })).rejects.toMatchObject({
        code: "E_COMPILE",
        message: expect.stringContaining("未解決"),
      });
    },
  );

  it.runIf(process.env.TECTONIC_INTEGRATION === "1").each([
    ["inline-math", String.raw`\arabic{equation}`, ""],
    ["display-math", String.raw`\thecustom`, String.raw`\newcounter{custom}`],
  ] as const)(
    "requires the full document for %s with an indirect counter reference",
    async (mode, counter, setup) => {
      const document = buildFragmentDocument(
        String.raw`\showEqA`,
        String.raw`${setup}
\newcommand{\formatCounter}{${counter}}
\newcommand{\showEqA}{\text{Equation \formatCounter}}`,
        mode,
      );
      await expect(compileFragment({ document })).rejects.toMatchObject({
        code: "E_COMPILE",
        message: expect.stringContaining("部分コンパイルに失敗"),
      });
    },
  );

  it.runIf(process.env.TECTONIC_INTEGRATION === "1")(
    "still renders an independent inline macro from the preamble with dimensions",
    async () => {
      const document = buildFragmentDocument(
        String.raw`\independent`,
        String.raw`\newcommand{\independent}{x+1}`,
        "inline-math",
      );
      expect(await compileFragment({ document })).toMatchObject({ pdf: expect.any(Uint8Array) });
    },
  );

  it.runIf(process.env.TECTONIC_INTEGRATION === "1")(
    "requires the full document when an indirect refcount macro reads a label",
    async () => {
      const document = buildFragmentDocument(
        String.raw`\showEqA`,
        String.raw`\usepackage{refcount}
\newcommand{\refValue}{\getrefnumber{eq:a}}
\newcommand{\showEqA}{\text{Equation \refValue}}`,
        "inline-math",
      );
      await expect(compileFragment({ document })).rejects.toMatchObject({
        code: "E_COMPILE",
        message: expect.stringContaining("部分コンパイルに失敗"),
      });
    },
  );

  it.runIf(process.env.TECTONIC_INTEGRATION === "1").each([
    [
      "inline-math",
      String.raw`\AtBeginDocument{\edef\refValue{\getrefnumber{eq:a}}}`,
      String.raw`\showEqA`,
    ],
    [
      "raw",
      String.raw`\AtBeginDocument{\edef\refValue{\getrefnumber{eq:a}}}`,
      String.raw`\begin{tikzpicture}\node {\(\showEqA\)};\end{tikzpicture}`,
    ],
    [
      "figure",
      String.raw`\let\savedLookup\getrefnumber
\newcommand{\refValue}{\savedLookup{eq:a}}`,
      String.raw`\begin{tikzpicture}\node {\(\showEqA\)};\end{tikzpicture}`,
    ],
  ] as const)(
    "rejects document references saved by the preamble in %s",
    async (mode, setup, body) => {
      const document = buildFragmentDocument(
        body,
        String.raw`\usepackage{refcount}
${setup}
\newcommand{\showEqA}{\text{Equation \refValue}}`,
        mode,
      );
      await expect(compileFragment({ document })).rejects.toMatchObject({
        code: "E_COMPILE",
        message: expect.stringContaining("部分コンパイルに失敗"),
      });
    },
  );

  it.runIf(process.env.TECTONIC_INTEGRATION === "1")(
    "still typesets an independent TikZ node when the preamble saves a reference",
    async () => {
      const document = buildFragmentDocument(
        String.raw`\begin{tikzpicture}\node {Independent};\end{tikzpicture}`,
        String.raw`\usepackage{refcount}
\AtBeginDocument{\edef\unusedRef{\getrefnumber{eq:a}}}`,
        "figure",
      );
      expect(await compileFragment({ document })).toMatchObject({ pdf: expect.any(Uint8Array) });
    },
  );

  it.runIf(process.env.TECTONIC_INTEGRATION === "1")(
    "forwards labeled non-log begin and non-begindocument hooks",
    async () => {
      const document = buildFragmentDocument(
        String.raw`\text{\fragmentBefore\fragmentDocument}`,
        String.raw`\AddToHook{begindocument/before}[fragment-before]{\def\fragmentBefore{Before}}
\AddToHook{env/document/begin}[fragment-document]{\def\fragmentDocument{Document}}`,
        "inline-math",
      );
      expect(await compileFragment({ document })).toMatchObject({ pdf: expect.any(Uint8Array) });
    },
  );

  it.runIf(process.env.TECTONIC_INTEGRATION === "1").each([
    { label: "AtBeginDocument", hook: REFERENCE_LOG_HOOK, packaged: false },
    {
      label: "reversed comparison",
      hook: String.raw`\AtBeginDocument{\ifnum0<\getrefnumber{eq:a}\relax\typeout{Available}\fi}`,
      packaged: false,
    },
    {
      label: "comments and both branches",
      hook: String.raw`\AtBeginDocument{% hook start
\ifnum % compare
\getrefnumber{eq:a}>0\relax\typeout{Available}\else\typeout{Unavailable}\fi
}`,
      packaged: false,
    },
    {
      label: "unlabeled direct AddToHook",
      hook: DIRECT_REFERENCE_LOG_HOOK,
      packaged: false,
    },
    {
      label: "labeled direct AddToHook",
      hook: LABELED_DIRECT_REFERENCE_LOG_HOOK,
      packaged: false,
    },
    {
      label: "hook registered by a deck-relative package",
      hook: LABELED_DIRECT_REFERENCE_LOG_HOOK,
      packaged: true,
    },
  ])(
    "keeps independently typeset fragments with $label",
    async ({ hook, packaged }) => {
      const preamble = String.raw`${packaged ? "\\usepackage{reference-log}" : `\\usepackage{refcount}\n${hook}`}
\AtBeginDocument{\edef\refValue{\getrefnumber{eq:a}}}
\newcommand{\showEqA}{\text{Equation \refValue}}`;
      const deckDirectory = packaged
        ? await mkdtemp(join(tmpdir(), "beamer-refcount-package-"))
        : undefined;
      try {
        if (deckDirectory) {
          await writeFile(
            join(deckDirectory, "reference-log.sty"),
            String.raw`\ProvidesPackage{reference-log}
\RequirePackage{refcount}
${hook}`,
          );
        }
        for (const [mode, independent, dependent] of [
          ["inline-math", "x+1", String.raw`\showEqA`],
          [
            "figure",
            String.raw`\begin{tikzpicture}\draw (0,0) rectangle (1,1);\end{tikzpicture}`,
            String.raw`\begin{tikzpicture}\node {\(\showEqA\)};\end{tikzpicture}`,
          ],
        ] as const) {
          const document = buildFragmentDocument(independent, preamble, mode);
          expect(await compileFragment({ document, cwd: deckDirectory })).toMatchObject({
            pdf: expect.any(Uint8Array),
          });
          await expect(
            compileFragment({
              document: buildFragmentDocument(dependent, preamble, mode),
              cwd: deckDirectory,
            }),
          ).rejects.toMatchObject({
            code: "E_COMPILE",
            message: expect.stringContaining(
              "A document reference or counter requires the full deck",
            ),
          });
        }
      } finally {
        if (deckDirectory) await rm(deckDirectory, { recursive: true, force: true });
      }
    },
    20_000,
  );

  it.runIf(process.env.TECTONIC_INTEGRATION === "1").each([
    ["stateful branch", String.raw`\typeout{Available}\else\def\saved{no}`],
    ["nonliteral message", String.raw`\typeout{\saved}`],
  ])("keeps a reference hook with a %s guarded", async (_label, branches) => {
    const document = buildFragmentDocument(
      "x+1",
      String.raw`\usepackage{refcount}
\AtBeginDocument{\ifnum0<\getrefnumber{eq:a}\relax${branches}\fi}`,
      "inline-math",
    );
    await expect(compileFragment({ document })).rejects.toMatchObject({
      code: "E_COMPILE",
      message: expect.stringContaining("Missing number"),
    });
  });

  it.runIf(process.env.TECTONIC_INTEGRATION === "1")(
    "keeps a 3cm figure fragment at its natural PDF width",
    async () => {
      const result = await compileFragment({
        document: buildFragmentDocument("\\rule{3cm}{4pt}", "", "figure"),
        timeoutMs: 120_000,
      });
      // Tectonic may put the page dictionary in a compressed object stream; PDF.js resolves it
      // instead of assuming that /MediaBox is a plain-text PDF token.
      const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
      const loadingTask = pdfjs.getDocument({ data: result.pdf });
      try {
        const document = await loadingTask.promise;
        const viewport = (await document.getPage(1)).getViewport({ scale: 1 });
        expect(viewport.width).toBeGreaterThan(84);
        expect(viewport.width).toBeLessThan(87);
      } finally {
        await loadingTask.destroy();
      }
    },
    180_000,
  );
});

describe("fragmentDependencies", () => {
  it("画像・入力ファイル・データ表・ローカル .sty の参照を出現順に拾い、拡張子は補完しない", () => {
    expect(
      fragmentDependencies(
        [
          "\\usepackage[final]{mystyle,tikz}",
          "\\begin{tikzpicture}",
          "\\node {\\includegraphics[width=2cm]{figs/plot}};",
          "\\addplot[blue] table[x=t,y=v] {data/run1.dat};",
          "\\pgfplotstableread{data/run2.csv}\\tbl",
          "\\input{parts/inner.tex}",
          "\\end{tikzpicture}",
        ].join("\n"),
      ),
    ).toEqual([
      "mystyle.sty",
      "tikz.sty",
      "figs/plot",
      "data/run1.dat",
      "data/run2.csv",
      "parts/inner.tex",
    ]);
  });

  it("コメントの中・インラインデータ・同じ参照の重複は拾わない", () => {
    expect(
      fragmentDependencies(
        [
          "% \\includegraphics{commented.png}",
          "\\includegraphics{a.png} % \\input{also-commented}",
          "\\includegraphics{a.png}",
          "\\addplot table {",
          "1 2",
          "3 4",
          "};",
          "100\\% \\includegraphics{after-escaped-percent.png}",
        ].join("\n"),
      ),
    ).toEqual(["a.png", "after-escaped-percent.png"]);
    expect(fragmentDependencies("\\draw (0,0) -- (1,1);")).toEqual([]);
  });
});

describe("compileFragment", () => {
  const FAKE_PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]); // %PDF-1.7

  function runner(
    calls: {
      command: string;
      args: string[];
      cwd: string;
      restartTimeoutOn?: (line: string) => boolean;
    }[],
  ): ProcessRunner {
    return {
      async run(command, args, options) {
        calls.push({
          command,
          args,
          cwd: options.cwd,
          ...(options.restartTimeoutOn ? { restartTimeoutOn: options.restartTimeoutOn } : {}),
        });
        if (args[0] === "--version")
          return { exitCode: 0, stdout: "tectonic 0.16.9\n", stderr: "" };
        const outdir = args[args.indexOf("--outdir") + 1] as string;
        await writeFile(join(outdir, "fragment.pdf"), FAKE_PDF);
        await writeFile(join(outdir, "fragment.log"), "ok\n");
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };
  }

  it("一時ディレクトリに fragment.tex を書いてコンパイルし、PDF のバイト列を返して片づける", async () => {
    const calls: Parameters<typeof runner>[0] = [];
    const temps: string[] = [];
    const makeTemp = async (prefix: string) => {
      const dir = await mkdtemp(join(tmpdir(), prefix));
      temps.push(dir);
      return dir;
    };
    const result = await compileFragment(
      { document: "\\documentclass{standalone}\\begin{document}x\\end{document}", cwd: "/deck" },
      { runner: runner(calls), temporaryDirectory: makeTemp },
    );
    expect(result.engineVersion).toBe("0.16.9");
    expect(Array.from(result.pdf)).toEqual(Array.from(FAKE_PDF));
    expect(calls.map((call) => call.args[0])).toEqual(["--version", "-X"]);
    const compile = calls[1];
    expect(compile?.cwd).toBe("/deck");
    expect(compile?.restartTimeoutOn?.("note: downloading standalone.cls")).toBe(true);
    expect(calls[0]?.restartTimeoutOn).toBeUndefined();
    expect(compile?.args.slice(1, 7)).toEqual([
      "compile",
      "-Z",
      "search-path=/deck",
      "--keep-logs",
      "--outdir",
      temps[0],
    ]);
    expect(compile?.args[7]).toBe(join(temps[0] as string, "fragment.tex"));
    await expect(readFile(join(temps[0] as string, "fragment.tex"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("successful PDF with unresolved references falls back instead of showing ??", async () => {
    const unresolved: ProcessRunner = {
      run: async (_command, args) => {
        if (args[0] === "--version") return { exitCode: 0, stdout: "tectonic 0.17.0", stderr: "" };
        const outdir = args[args.indexOf("--outdir") + 1] as string;
        await writeFile(join(outdir, "fragment.pdf"), FAKE_PDF);
        await writeFile(
          join(outdir, "fragment.log"),
          "LaTeX Warning: Reference `eq:a' on page 1 undefined on input line 8.\nLaTeX Warning: There were undefined references.\n",
        );
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };
    await expect(compileFragment({ document: "x" }, { runner: unresolved })).rejects.toMatchObject({
      code: "E_COMPILE",
      message: expect.stringContaining("未解決"),
    });
  });

  it("コンパイルの失敗は E_COMPILE で、tectonic の出力を message に載せる", async () => {
    const failing: ProcessRunner = {
      run: async (_command, args) =>
        args[0] === "--version"
          ? { exitCode: 0, stdout: "tectonic 0.16.9", stderr: "" }
          : { exitCode: 1, stdout: "", stderr: "! Undefined control sequence.\nl.3 \\bad" },
    };
    await expect(compileFragment({ document: "\\bad" }, { runner: failing })).rejects.toMatchObject(
      {
        code: "E_COMPILE",
        texFailed: true,
        message: expect.stringContaining("Undefined control sequence"),
      },
    );
  });

  it("Tectonic の panic は TeX のエラーとして扱わない(#205)", async () => {
    const panicking: ProcessRunner = {
      run: async (_command, args) =>
        args[0] === "--version"
          ? { exitCode: 0, stdout: "tectonic 0.16.9", stderr: "" }
          : {
              exitCode: 101,
              stdout: "",
              stderr:
                "thread 'main' (64083727) panicked at src/config.rs:154:18:\ncalled `Result::unwrap()` on an `Err` value\n",
            },
    };
    await expect(
      compileFragment({ document: "\\bad" }, { runner: panicking }),
    ).rejects.toMatchObject({ code: "E_COMPILE", texFailed: false });
  });

  it("生成 PDF が上限を超えたら読み込まずに E_COMPILE にする", async () => {
    const calls: { command: string; args: string[]; cwd: string }[] = [];
    await expect(
      compileFragment(
        { document: "x", maxOutputBytes: FAKE_PDF.length - 1 },
        { runner: runner(calls) },
      ),
    ).rejects.toMatchObject({
      code: "E_COMPILE",
      message: expect.stringContaining("大きすぎます"),
    });
    const ok = await compileFragment(
      { document: "x", maxOutputBytes: FAKE_PDF.length },
      { runner: runner(calls) },
    );
    expect(Array.from(ok.pdf)).toEqual(Array.from(FAKE_PDF));
  });

  it("tectonic が無ければ E_TECTONIC_NOT_FOUND", async () => {
    const absent: ProcessRunner = {
      run: async () => {
        const error = new Error("spawn tectonic ENOENT") as NodeJS.ErrnoException;
        error.code = "ENOENT";
        throw error;
      },
    };
    await expect(compileFragment({ document: "x" }, { runner: absent })).rejects.toMatchObject({
      code: "E_TECTONIC_NOT_FOUND",
    });
  });
});
