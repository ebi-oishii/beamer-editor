import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, rmdirSync, symlinkSync, unlinkSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  type CompileDeckFramesRequest,
  compileDeckFrames,
  findDeckFrames,
  PdfExportError,
  type PdfExportProgress,
} from "@beamer-editor/compiler";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type CliDependencies,
  EXIT_CODE,
  exitCodeForError,
  parseCheckArgs,
  parseExportArgs,
  parsePreviewCheckArgs,
  parseSnapshotArgs,
  run,
  writeVerificationReport,
} from "../src/cli.ts";

const ROOT = resolve(import.meta.dirname, "../../..");
const require = createRequire(import.meta.url);
// tsx executes workspace TypeScript and its .js-specifier imports in the subprocess just like Node ESM.
const tsxLoader = pathToFileURL(require.resolve("tsx")).href;
const temporaryDirectories: string[] = [];

const directoryLinkType = process.platform === "win32" ? "junction" : "dir";

async function symlinkDirectory(target: string, path: string): Promise<void> {
  await symlink(target, path, directoryLinkType);
}

function symlinkDirectorySync(target: string, path: string): void {
  symlinkSync(target, path, directoryLinkType);
}

function removeDirectoryLink(path: string): void {
  if (process.platform === "win32") rmdirSync(path);
  else unlinkSync(path);
}

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(`${tmpdir()}/beamer-editor-cli-`);
  temporaryDirectories.push(directory);
  return directory;
}

async function fixture(name: string, source: string): Promise<{ path: string; argvPath: string }> {
  const directory = await temporaryDirectory();
  const path = `${directory}/${name}`;
  await writeFile(path, source, "utf8");
  return { path, argvPath: relative(ROOT, path) };
}

/**
 * キャンバスとスタイルの定義を読むデッキ(deck init のデッキと同じく、deck の語彙を使っても L025 に
 * ならない)。行番号を変えないよう、`\input` は `\documentclass` と同じ行に置く。
 */
function deck(body: string): string {
  return `%% deck-source-version: 1
\\documentclass[aspectratio=169]{beamer}\\input{deck-canvas-preamble}\\input{deck-style-preamble}
\\begin{document}
${body}
\\end{document}
`;
}

function runCli(...args: string[]) {
  return spawnSync(
    process.execPath,
    [`--import=${tsxLoader}`, "packages/cli/src/cli.ts", ...args],
    {
      cwd: ROOT,
      encoding: "utf8",
    },
  );
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
  );
});

describe("deck lint", () => {
  it("reports L021 as a warning in text and JSON with UTF-16-aware locations", async () => {
    const source = await fixture("yen.tex", deck("😀日本語 ¥section{Title}"));
    const text = runCli("lint", source.argvPath);
    expect(text.status).toBe(1);
    expect(text.stdout).toContain("warning L021");
    expect(text.stdout).toContain(":4:7:");

    const json = runCli("lint", source.argvPath, "--json");
    expect(json.status).toBe(1);
    expect(JSON.parse(json.stdout)).toMatchObject({
      diagnostics: [
        { code: "L021", severity: "warning", location: { line: 4, column: 7, endColumn: 8 } },
      ],
      summary: { errors: 0, warnings: 1, infos: 0 },
    });
  });

  it("uses the deck directory for relative logo and image probes", async () => {
    const directory = await temporaryDirectory();
    await writeFile(
      `${directory}/logo.png`,
      Buffer.from([
        137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1,
      ]),
    );
    await writeFile(`${directory}/page.pdf`, "%PDF-1.4\n/MediaBox [0 0 100 100]\n", "utf8");
    const file = `${directory}/deck.tex`;
    await writeFile(
      file,
      deck(`%% style:begin
\\decklogo[x=0,y=0,w=0.1]{logo.png}
%% style:end
\\begin{frame}[label=canvas]{Canvas}
\\begin{deckcanvas}
\\deckimage[x=0,y=0,w=1]{page.pdf}
\\end{deckcanvas}
\\end{frame}`),
      "utf8",
    );
    const result = runCli("lint", relative(ROOT, file));
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`${relative(ROOT, file)}: OK\n`);
    expect(result.stderr).toBe("");
  });

  it("reports warnings, errors, info, and stable JSON locations", async () => {
    const warning = await fixture(
      "warning.tex",
      deck(`\\begin{frame}[label=canvas]{Canvas}
\\begin{deckcanvas}
\\begin{decktext}[x=0.8,y=1,w=0.3,size=normal]text\\end{decktext}
\\end{deckcanvas}
\\end{frame}`),
    );
    const warningResult = runCli("lint", warning.argvPath, "--json");
    expect(warningResult.status).toBe(1);
    expect(warningResult.stderr).toBe("");
    expect(warningResult.stdout.endsWith("\n")).toBe(true);
    const warningJson = JSON.parse(warningResult.stdout) as Record<string, unknown>;
    expect(Object.keys(warningJson)).toEqual(["file", "diagnostics", "summary"]);
    expect(warningJson).toEqual({
      file: warning.argvPath,
      diagnostics: [
        {
          code: "L012",
          severity: "warning",
          message: "キャンバス要素が本文領域からはみ出しています(x, y, w が 0〜1 の範囲外)",
          location: { line: 6, column: 17, endLine: 6, endColumn: 46 },
        },
      ],
      summary: { errors: 0, warnings: 1, infos: 0 },
    });
    const diagnostic = warningJson.diagnostics as Array<Record<string, unknown>>;
    expect(Object.keys(diagnostic[0] as Record<string, unknown>)).toEqual([
      "code",
      "severity",
      "message",
      "location",
    ]);
    expect(Object.keys(diagnostic[0]?.location as Record<string, unknown>)).toEqual([
      "line",
      "column",
      "endLine",
      "endColumn",
    ]);
    expect(Object.keys(warningJson.summary as Record<string, unknown>)).toEqual([
      "errors",
      "warnings",
      "infos",
    ]);
    expect(warningResult.stdout).toMatch(
      /^\{\n {2}"file": .+\n {2}"diagnostics": \[\n {4}\{\n {6}"code": "L012",\n {6}"severity": "warning",\n {6}"message": .+\n {6}"location": \{\n {8}"line": 6,\n {8}"column": 17,\n {8}"endLine": 6,\n {8}"endColumn": 46\n {6}\}\n {4}\}\n {2}\],\n {2}"summary": \{\n {4}"errors": 0,\n {4}"warnings": 1,\n {4}"infos": 0\n {2}\}\n\}\n$/,
    );

    const error = await fixture(
      "error.tex",
      deck(`\\begin{frame}[label=canvas]{Canvas}
\\begin{deckcanvas}
\\begin{decktext}[x=0,y=0,w=1,size=huge]日本語\\end{decktext}
\\end{deckcanvas}
\\end{frame}`).replace(/\n/g, "\r\n"),
    );
    const errorResult = runCli("lint", error.argvPath);
    expect(errorResult.status).toBe(2);
    expect(errorResult.stdout).toContain("error L013");

    const info = await fixture(
      "info.tex",
      deck("\\begin{frame}{😀}\\unknowncommand{日本語}\\end{frame}").replace(/\n/g, "\r\n"),
    );
    const infoResult = runCli("lint", info.argvPath, "--json");
    expect(infoResult.status).toBe(0);
    const infoJson = JSON.parse(infoResult.stdout);
    expect(infoJson.diagnostics).toEqual([
      expect.objectContaining({
        code: "L001",
        severity: "info",
        location: { line: 4, column: 18, endLine: 4, endColumn: 38 },
      }),
    ]);
  });

  it("keeps usage and I/O errors on stderr", () => {
    const usage = runCli("lint", "--write", "missing.tex", "--json");
    expect(usage.status).toBe(3);
    expect(usage.stdout).toBe("");
    expect(JSON.parse(usage.stderr)).toEqual({
      error: { code: "E_USAGE", message: "lint は --write をサポートしません" },
    });
    const io = runCli("format", "missing.tex");
    expect(io.status).toBe(3);
    expect(io.stdout).toBe("");
    expect(io.stderr).toContain("読み込みに失敗しました");
    const ioJson = runCli("format", "missing.tex", "--json");
    expect(ioJson.status).toBe(3);
    expect(ioJson.stdout).toBe("");
    const ioError = JSON.parse(ioJson.stderr) as { error: Record<string, unknown> };
    expect(Object.keys(ioError)).toEqual(["error"]);
    expect(Object.keys(ioError.error)).toEqual(["code", "message"]);
    expect(ioError.error.code).toBe("E_IO");
    expect(ioError.error.message).toContain("読み込みに失敗しました: missing.tex:");
  });

  it("maps all E_* operational failures to the stable exit code", () => {
    expect(exitCodeForError("E_USAGE")).toBe(EXIT_CODE.operationalFailure);
    expect(exitCodeForError("E_IO")).toBe(EXIT_CODE.operationalFailure);
    expect(exitCodeForError("E_INTERNAL")).toBe(EXIT_CODE.operationalFailure);
  });

  it("treats an unknown font fetch as an operational failure without changing its JSON result", () => {
    const result = runCli("fonts", "fetch", "Unknown Family", "--json");

    expect(result.status).toBe(3);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({
      family: "Unknown Family",
      status: "unknown-family",
      fetched: [],
      installed: [],
    });
  });

  it("treats options without a command as usage errors but retains bare deck behavior", () => {
    const bare = runCli();
    expect(bare.status).toBe(0);
    expect(bare.stdout).toBe("");
    expect(bare.stderr).toContain("使い方: deck");

    const json = runCli("--json");
    expect(json.status).toBe(3);
    expect(json.stdout).toBe("");
    expect(JSON.parse(json.stderr)).toEqual({
      error: { code: "E_USAGE", message: "コマンドを指定してください" },
    });

    const write = runCli("--write");
    expect(write.status).toBe(3);
    expect(write.stdout).toBe("");
    expect(write.stderr).toContain("コマンドを指定してください");
    expect(write.stderr).toContain("使い方: deck");
  });

  it("keeps human usage errors on stderr and operational exit code 3", () => {
    const result = runCli("unknown-command");
    expect(result.status).toBe(EXIT_CODE.operationalFailure);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      "不明なコマンド: unknown-command\n" +
        "使い方: deck <command> ...\n\n" +
        "  deck init [directory] [--json]      新規または空のディレクトリへ新規デッキを生成\n" +
        "  deck init <directory> --update-skill [--json]  既存ディレクトリの .claude と .agents 配下の skills/beamer-deck/ を更新\n" +
        "  deck init <file> --update-preamble [--json]  デッキのツール管理プリアンブルを現行の内容に差し替える\n" +
        "  deck lint <file> [--json]           デッキを検査\n" +
        "  deck format <file> [--write] [--json]  デッキを正規化\n" +
        "  deck outline <file> [--json]        フレーム一覧を表示\n" +
        "  deck preview-check <file> [--frame <N|LABEL|label:LABEL>] [--layout] [--capture <directory>] [--json]  編集プレビューを検査\n" +
        "  deck verify <file> [--layout] [--tectonic <path>] [--report <file>] [--json]  検査結果を短く集約\n" +
        "  deck check <file> [--tectonic <path>] [--json]  実コンパイルで検査\n" +
        "  deck snapshot <file> -o <directory> [--frame <N|LABEL|label:LABEL>] [--tectonic <path>] [--json]\n" +
        "  deck export <file> --format pdf [-o <file>] [--overwrite] [--tectonic <path>] [--json]\n" +
        "  deck export <file> --format html [-o <directory>] [--overwrite] [--json]\n" +
        "  deck fonts status [--json]          フォントカタログ全 family の解決状態\n" +
        '  deck fonts fetch [family] [--json]  family(既定 "Noto Sans CJK JP")を取得・配置\n',
    );
  });
});

describe("deck preview-check", () => {
  it("parses the existing frame address form", () => {
    expect(
      parsePreviewCheckArgs(["talk.tex", "--frame", "label:42", "--layout", "--json"]),
    ).toEqual({
      input: "talk.tex",
      frame: "label:42",
      layout: true,
      capture: undefined,
      json: true,
      error: undefined,
    });
  });

  it("requires layout before it accepts a new capture directory", () => {
    expect(parsePreviewCheckArgs(["talk.tex", "--capture", "images"])).toMatchObject({
      capture: "images",
      error: "--capture には --layout を指定してください",
    });
    expect(parsePreviewCheckArgs(["talk.tex", "--layout", "--capture", "images"])).toMatchObject({
      capture: "images",
      layout: true,
      error: undefined,
    });
  });

  it("rejects capture before starting the browser when the deck has no frames", async () => {
    const source = await fixture("empty.tex", String.raw`\begin{document}\end{document}`);
    const inspectSavedPreview = vi.fn<CliDependencies["inspectSavedPreview"] & {}>();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(
        await run(["preview-check", source.path, "--layout", "--capture", "images", "--json"], {
          inspectSavedPreview,
        }),
      ).toBe(EXIT_CODE.operationalFailure);
      expect(inspectSavedPreview).not.toHaveBeenCalled();
      expect(JSON.parse(String(stderr.mock.calls[0]?.[0]))).toMatchObject({
        error: { code: "E_INPUT", message: "撮影できる frame がありません" },
      });
    } finally {
      stderr.mockRestore();
    }
  });

  it("keeps completed findings when a capture transport is unavailable", async () => {
    const input = join(ROOT, "fixtures/preview-phase3/layout.slide.tex");
    const inspectSavedPreview: NonNullable<CliDependencies["inspectSavedPreview"]> = async () => ({
      status: "completed",
      capture: { status: "unavailable", message: "capture write failed", files: [] },
      findings: [{ code: "B001", frame: 2 }],
    });
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(
        await run(
          [
            "preview-check",
            input,
            "--frame",
            "damaged",
            "--layout",
            "--capture",
            "new-images",
            "--json",
          ],
          { inspectSavedPreview },
        ),
      ).toBe(EXIT_CODE.operationalFailure);
      expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toMatchObject({
        checks: expect.arrayContaining([
          expect.objectContaining({ name: "layout", status: "completed" }),
        ]),
        capture: { output: "new-images", status: "unavailable", files: [] },
        diagnostics: [{ code: "B001", frame: { number: 2, label: "damaged" } }],
      });
    } finally {
      stdout.mockRestore();
    }
  });

  it("reports renderer diagnostics, missing images, and selected frames in JSON", async () => {
    const source = await fixture(
      "preview.tex",
      String.raw`\begin{document}
\begin{frame}[label=math]{Math}$\TeXOnlyCommand{x}$\end{frame}
\begin{frame}[label=image]{Image}\includegraphics{missing.png}\end{frame}
\end{document}`,
    );
    const all = runCli("preview-check", source.argvPath, "--json");
    expect(all.status).toBe(EXIT_CODE.lintError);
    expect(JSON.parse(all.stdout)).toMatchObject({
      checks: ["renderer", "image-references"],
      frames: [
        { number: 1, label: "math" },
        { number: 2, label: "image" },
      ],
      diagnostics: expect.arrayContaining([
        expect.objectContaining({
          code: "P001",
          severity: "info",
          frame: { number: 1, label: "math" },
        }),
        expect.objectContaining({
          code: "L004",
          severity: "error",
          frame: { number: 2, label: "image" },
        }),
      ]),
      summary: { errors: 1, warnings: 0, infos: 1 },
    });

    const frame = runCli("preview-check", source.argvPath, "--frame", "math", "--json");
    expect(frame.status).toBe(EXIT_CODE.success);
    expect(JSON.parse(frame.stdout)).toMatchObject({
      frames: [{ number: 1, label: "math" }],
      diagnostics: [expect.objectContaining({ code: "P001", frame: { number: 1, label: "math" } })],
      summary: { errors: 0, infos: 1 },
    });
  });

  it("reports a custom TeX color only for its selected fixture frame", () => {
    const input = "fixtures/preview-phase4/custom-color.slide.tex";
    const custom = runCli("preview-check", input, "--frame", "custom-color", "--json");
    const clean = runCli("preview-check", input, "--frame", "clean", "--json");

    expect(custom.status).toBe(EXIT_CODE.success);
    expect(JSON.parse(custom.stdout)).toMatchObject({
      frames: [{ number: 1, label: "custom-color" }],
      diagnostics: expect.arrayContaining([
        expect.objectContaining({
          code: "P004",
          severity: "info",
          frame: { number: 1, label: "custom-color" },
          location: expect.objectContaining({ line: 17, column: 3 }),
        }),
      ]),
    });
    expect(clean.status).toBe(EXIT_CODE.success);
    expect(JSON.parse(clean.stdout)).toMatchObject({ diagnostics: [], summary: { infos: 0 } });
  });

  it("does not report a color from an overridden deckfooter", async () => {
    const source = await fixture(
      "preview-footer.tex",
      String.raw`\documentclass{beamer}
%% style:begin
\deckfooter{\textcolor{ProjectInk}{overridden}}
\deckfooter{current footer}
%% style:end
\begin{document}\begin{frame}[label=clean]{Clean}body\end{frame}\end{document}`,
    );

    const result = runCli("preview-check", source.argvPath, "--frame", "clean", "--json");
    expect(result.status).toBe(EXIT_CODE.success);
    expect(JSON.parse(result.stdout)).toMatchObject({
      frames: [{ number: 1, label: "clean" }],
      diagnostics: [],
      summary: { infos: 0 },
    });
  });

  it("reports a requested layout inspection as unavailable, distinct from a clean renderer", async () => {
    const source = await fixture(
      "preview-layout.tex",
      String.raw`\begin{document}\begin{frame}{One}A\end{frame}\end{document}`,
    );
    vi.stubEnv("DECK_PREVIEW_BROWSER", join(source.path, "nonexistent-browser"));
    try {
      const result = runCli("preview-check", source.argvPath, "--layout", "--json");
      expect(result.status).toBe(EXIT_CODE.operationalFailure);
      expect(JSON.parse(result.stdout)).toMatchObject({
        checks: [
          { name: "renderer", status: "completed" },
          { name: "image-references", status: "completed" },
          ...["layout", "image-load", "overflow", "editable-elements"].map((name) => ({
            name,
            status: "unavailable",
            scope: "html-without-fragments",
          })),
        ],
        diagnostics: [],
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps confirmed source diagnostics when the timed-out browser is unavailable", async () => {
    const input = join(ROOT, "fixtures/preview-phase3/layout.slide.tex");
    const inspectSavedPreview: NonNullable<CliDependencies["inspectSavedPreview"]> = async (
      _input,
      deck,
    ) => {
      expect(deck.frames.map((frame) => frame.index)).toEqual([2]);
      return {
        status: "unavailable",
        message: "Image decoding timed out",
        findings: [{ code: "B001", frame: 2 }],
      };
    };
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      const args = ["preview-check", input, "--frame", "damaged", "--layout"];
      expect(await run([...args, "--json"], { inspectSavedPreview })).toBe(
        EXIT_CODE.operationalFailure,
      );
      expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toMatchObject({
        checks: expect.arrayContaining([
          expect.objectContaining({ name: "image-load", status: "unavailable" }),
        ]),
        frames: [{ number: 2, label: "damaged" }],
        diagnostics: [
          {
            code: "B001",
            severity: "error",
            frame: { number: 2, label: "damaged" },
            location: { line: 11 },
          },
        ],
        summary: { errors: 1 },
      });
      stdout.mockClear();
      expect(await run(args, { inspectSavedPreview })).toBe(EXIT_CODE.operationalFailure);
      const output = stdout.mock.calls.map(([value]) => String(value)).join("");
      expect(output).toContain("Image decoding timed out");
      expect(output).toContain("error B001");
    } finally {
      stdout.mockRestore();
    }
  });

  it("limits browser inspection to the requested frame and maps findings to original source locations", async () => {
    const input = join(ROOT, "fixtures/preview-phase3/layout.slide.tex");
    const inspectSavedPreview = vi.fn<CliDependencies["inspectSavedPreview"] & {}>(
      async (_input, deck) => {
        expect(deck.frames.map((frame) => frame.index)).toEqual([3]);
        expect(deck.frames[0]?.canvasElements?.[0]?.editable).toBe(true);
        return {
          status: "completed",
          findings: [{ code: "B003", frame: 3, elementId: "canvas-image-0" }],
        };
      },
    );
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      const exit = await run(
        ["preview-check", input, "--frame", "label:overflow", "--layout", "--json"],
        {
          inspectSavedPreview,
        },
      );
      expect(exit).toBe(EXIT_CODE.lintError);
      expect(inspectSavedPreview).toHaveBeenCalledOnce();
      expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toMatchObject({
        frames: [{ number: 3, label: "overflow" }],
        checks: expect.arrayContaining([
          { name: "editable-elements", status: "completed", scope: "html-without-fragments" },
        ]),
        diagnostics: [
          {
            code: "B003",
            severity: "error",
            frame: { number: 3, label: "overflow" },
            location: { line: 16, column: 11 },
          },
        ],
      });
    } finally {
      stdout.mockRestore();
    }
  });

  it("reports the browser scope when independent math has yet to be typeset", async () => {
    const source = await fixture(
      "preview-fragment-width.tex",
      String.raw`%% preamble-extra:begin
\newcommand{\wideRule}{\rule{600pt}{1pt}}
%% preamble-extra:end
\begin{document}
\begin{frame}{Standalone width}
See $\wideRule$.
\end{frame}
\end{document}`,
    );
    const inspectSavedPreview: NonNullable<CliDependencies["inspectSavedPreview"]> = async (
      _input,
      deck,
    ) => {
      expect(deck.rawBlocks).toMatchObject([{ mode: "inline-math", tex: "\\wideRule" }]);
      return { status: "completed", findings: [] };
    };
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(
        await run(["preview-check", source.path, "--layout", "--json"], { inspectSavedPreview }),
      ).toBe(EXIT_CODE.success);
      expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toMatchObject({
        checks: expect.arrayContaining([
          { name: "overflow", status: "completed", scope: "html-without-fragments" },
        ]),
        diagnostics: [{ code: "P001" }],
      });
      stdout.mockClear();
      expect(await run(["preview-check", source.path, "--layout"], { inspectSavedPreview })).toBe(
        EXIT_CODE.success,
      );
      expect(stdout.mock.calls.map(([value]) => String(value)).join("")).toContain(
        "ブラウザー検査の対象は部分コンパイル画像を差し込む前の HTML です。",
      );
    } finally {
      stdout.mockRestore();
    }
  });

  it("aggregates broken decorations at their effective declaration and reports inspected frames", async () => {
    const source = await fixture(
      "decoration.slide.tex",
      String.raw`%% preamble-extra:begin
\usepackage{beamerthemecorporate}

\decklogo[x=0.05,y=0.05,w=0.1]{broken-logo.png}
%% preamble-extra:end
%% style:begin
\deckbackground{broken.png}
\deckbackground[title]{broken-title.png}
%% style:end
\begin{document}
\begin{frame}[label=cover]\titlepage\end{frame}
\begin{frame}[label=first]First\end{frame}
\begin{frame}[label=second]Second\end{frame}
\end{document}`,
    );
    const dir = dirname(source.path);
    await writeFile(
      join(dir, "beamerthemecorporate.sty"),
      String.raw`\deckbackground{overridden.png}`,
    );
    for (const file of ["broken.png", "broken-logo.png", "broken-title.png", "overridden.png"])
      await writeFile(join(dir, file), "exists");
    const inspectSavedPreview: NonNullable<CliDependencies["inspectSavedPreview"]> = async (
      _input,
      deck,
    ) => ({
      status: "completed",
      findings: deck.frames.flatMap(({ index }) => [
        { code: "B001", frame: index, decoration: index === 1 ? "titleBackground" : "background" },
        { code: "B001", frame: index, decoration: "logo" },
      ]),
    });
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      const check = async (filter: string[]) => {
        stdout.mockClear();
        expect(
          await run(["preview-check", source.path, "--layout", "--json", ...filter], {
            inspectSavedPreview,
          }),
        ).toBe(EXIT_CODE.lintError);
        return JSON.parse(String(stdout.mock.calls[0]?.[0])).diagnostics;
      };
      expect(await check([])).toMatchObject([
        {
          code: "B001",
          frame: null,
          reference: "broken-title.png",
          location: { line: 8 },
          affectedFrames: [1],
        },
        {
          code: "B001",
          frame: null,
          reference: "broken-logo.png",
          location: { line: 4 },
          affectedFrames: [1, 2, 3],
        },
        {
          code: "B001",
          frame: null,
          reference: "broken.png",
          location: { line: 7 },
          affectedFrames: [2, 3],
        },
      ]);
      expect(await check(["--frame", "second"])).toMatchObject([
        { code: "B001", reference: "broken.png", location: { line: 7 }, affectedFrames: [3] },
        { code: "B001", reference: "broken-logo.png", location: { line: 4 }, affectedFrames: [3] },
      ]);
    } finally {
      stdout.mockRestore();
    }
  });

  // Chrome is opt-in so tests never start a local GUI process without the
  // repository's test launch approval, including on macOS in headless mode.
  it.skipIf(!process.env.DECK_TEST_LAYOUT_BROWSER)(
    "decodes real images and measures browser overflow",
    () => {
      vi.stubEnv("DECK_PREVIEW_BROWSER", process.env.DECK_TEST_LAYOUT_BROWSER);
      const input = join(ROOT, "fixtures/preview-phase3/layout.slide.tex");
      try {
        const all = runCli("preview-check", input, "--layout", "--json");
        expect(all.status, all.stderr || all.stdout).toBe(EXIT_CODE.lintError);
        expect(JSON.parse(all.stdout)).toMatchObject({
          diagnostics: [
            { code: "B001", frame: { label: "damaged" }, location: { line: 12 } },
            { code: "B002", frame: { label: "overflow" }, location: { line: 16 } },
          ],
        });
        const clean = runCli("preview-check", input, "--frame", "clean", "--layout", "--json");
        expect(clean.status, clean.stderr || clean.stdout).toBe(EXIT_CODE.success);
        expect(JSON.parse(clean.stdout)).toMatchObject({
          frames: [{ number: 1, label: "clean" }],
          checks: expect.arrayContaining([
            { name: "layout", status: "completed", scope: "html-without-fragments" },
          ]),
          diagnostics: [],
        });
      } finally {
        vi.unstubAllEnvs();
      }
    },
    60_000,
  );

  it("returns an input error for an unknown frame selector", async () => {
    const source = await fixture(
      "preview.tex",
      String.raw`\begin{document}\begin{frame}{One}A\end{frame}\end{document}`,
    );
    const result = runCli("preview-check", source.argvPath, "--frame", "absent", "--json");
    expect(result.status).toBe(EXIT_CODE.operationalFailure);
    expect(JSON.parse(result.stderr)).toMatchObject({ error: { code: "E_INPUT" } });
  });

  it("checks effective decorations and reports KaTeX and raw placeholders as information", async () => {
    const source = await fixture(
      "preview.tex",
      String.raw`%% preamble-extra:begin
\decklogo[x=0,y=0,w=0.1]{preamble-logo.png}
\deckbackground{preamble-bg.png}
%% preamble-extra:end
%% style:begin
\decklogo[x=0,y=0,w=0.1]{superseded-logo.png}
\decklogo[x=0,y=0,w=0.1]{available.png}
\deckbackground{available.png}
\deckbackground[title]{available.png}
%% style:end
\begin{document}
\begin{frame}[label=link]{Link}$\href{https://example.com}{x}$\end{frame}
\begin{frame}[label=wrapped]{Wrapped}
\resizebox{0.5\textwidth}{!}{\begin{tikzpicture}\end{tikzpicture}}
\end{frame}
\begin{frame}[label=raw]{Canvas}
\begin{deckcanvas}\begin{tikzpicture}\end{tikzpicture}\end{deckcanvas}
\end{frame}
\end{document}`,
    );
    await writeFile(join(dirname(source.path), "available.png"), "exists");
    const result = runCli("preview-check", source.argvPath, "--json");

    expect(result.status).toBe(EXIT_CODE.success);
    expect(JSON.parse(result.stdout)).toMatchObject({
      diagnostics: [
        { code: "P001", severity: "info", frame: { label: "link" }, location: { line: 12 } },
        { code: "P003", severity: "info", frame: { label: "wrapped" }, location: { line: 14 } },
        { code: "P003", severity: "info", frame: { label: "raw" }, location: { line: 17 } },
      ],
      summary: { errors: 0, warnings: 0, infos: 3 },
    });

    const text = await readFile(source.path, "utf8");
    await writeFile(source.path, text.replace("\\deckbackground{available.png}\n", ""));
    const titleOnlyOverride = runCli("preview-check", source.argvPath, "--json");
    expect(titleOnlyOverride.status).toBe(EXIT_CODE.lintError);
    const { diagnostics } = JSON.parse(titleOnlyOverride.stdout);
    expect(diagnostics.filter((entry: { code: string }) => entry.code === "L004")).toEqual([
      expect.objectContaining({
        frame: null,
        message: expect.stringContaining("preamble-bg.png"),
      }),
    ]);
  });

  it("reports missing canvas and template assets with the editor's local-path rules", async () => {
    const directory = await temporaryDirectory();
    const source = await fixture(
      "preview-assets.tex",
      String.raw`%% preamble-extra:begin
\usepackage{templates/corp/beamerthemecorp}
%% preamble-extra:end
\begin{document}
\begin{frame}[label=canvas]\begin{deckcanvas}\deckimage[x=0,y=0,w=1]{missing.png}\end{deckcanvas}\end{frame}
\end{document}`,
    );
    await mkdir(`${directory}/templates/corp`, { recursive: true });
    await writeFile(
      `${directory}/templates/corp/beamerthemecorp.sty`,
      String.raw`\logo{\includegraphics{templates/corp/missing-logo.png}}`,
    );
    const deck = `${directory}/preview-assets.tex`;
    await writeFile(deck, await readFile(source.path));
    const result = runCli("preview-check", relative(ROOT, deck), "--json");
    expect(result.status).toBe(EXIT_CODE.lintError);
    expect(JSON.parse(result.stdout).diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "L015",
          severity: "error",
          frame: { number: 1, label: "canvas" },
        }),
        expect.objectContaining({ code: "L023", severity: "warning", frame: null }),
      ]),
    );
  });

  it("uses expanded frames and only the decorations selected by the renderer", async () => {
    const generated = await fixture(
      "generated-preview.tex",
      String.raw`%% macros:begin
\newcommand{\twoslides}{\begin{frame}[label=one]{One}\includegraphics{missing-one.png}\end{frame}\begin{frame}[label=two]{Two}\includegraphics{missing-two.png}\includegraphics{missing-three.png}\end{frame}}
%% macros:end
\begin{document}\twoslides\end{document}`,
    );
    const all = runCli("preview-check", generated.argvPath, "--json");
    expect(all.status).toBe(EXIT_CODE.lintError);
    const generatedDiagnostics = JSON.parse(all.stdout).diagnostics.filter(
      (entry: { code: string }) => entry.code === "L004",
    );
    expect(generatedDiagnostics).toHaveLength(3);
    expect(generatedDiagnostics.map((entry: { reference: string }) => entry.reference)).toEqual([
      "missing-one.png",
      "missing-two.png",
      "missing-three.png",
    ]);
    const second = runCli("preview-check", generated.argvPath, "--frame", "two", "--json");
    expect(second.status).toBe(EXIT_CODE.lintError);
    expect(JSON.parse(second.stdout).diagnostics).toEqual([
      expect.objectContaining({ code: "L004", frame: { number: 2, label: "two" } }),
      expect.objectContaining({ code: "L004", frame: { number: 2, label: "two" } }),
    ]);

    const directory = await temporaryDirectory();
    await mkdir(`${directory}/templates`, { recursive: true });
    const template = `${directory}/templates/theme.sty`;
    await writeFile(
      template,
      String.raw`\deckbackground{missing-template.png}
\decklogo[x=0,y=0,w=0.1]{missing-template.png}`,
    );
    await writeFile(`${directory}/available.png`, "exists");
    const active = `${directory}/active.tex`;
    await writeFile(
      active,
      String.raw`%% preamble-extra:begin
\usepackage{templates/theme}
%% preamble-extra:end
\begin{document}\begin{frame}{Visible}x\end{frame}\end{document}`,
    );
    const activeResult = runCli("preview-check", relative(ROOT, active), "--json");
    expect(activeResult.status).toBe(EXIT_CODE.lintWarning);
    expect(JSON.parse(activeResult.stdout).diagnostics).toEqual([
      expect.objectContaining({ code: "L023", frame: null, reference: "missing-template.png" }),
    ]);

    await writeFile(
      template,
      String.raw`\setbeamertemplate{background}{\includegraphics{missing-template.png}}`,
    );
    const shadowed = `${directory}/shadowed.tex`;
    await writeFile(
      shadowed,
      String.raw`%% preamble-extra:begin
\usepackage{templates/theme}
%% preamble-extra:end
%% style:begin
\deckbackground{available.png}
%% style:end
\begin{document}\begin{frame}{Visible}x\end{frame}\end{document}`,
    );
    expect(runCli("preview-check", relative(ROOT, shadowed), "--json").status).toBe(
      EXIT_CODE.success,
    );

    const titleOnly = `${directory}/title-only.tex`;
    await writeFile(
      titleOnly,
      String.raw`%% style:begin
\deckbackground{missing-unused.png}
\deckbackground[title]{available.png}
%% style:end
\begin{document}\begin{frame}\titlepage\end{frame}\end{document}`,
    );
    expect(runCli("preview-check", relative(ROOT, titleOnly), "--json").status).toBe(
      EXIT_CODE.success,
    );

    const noTitle = `${directory}/no-title.tex`;
    await writeFile(
      noTitle,
      String.raw`%% style:begin
\deckbackground[title]{missing-unused.png}
%% style:end
\begin{document}\begin{frame}{Body}x\end{frame}\end{document}`,
    );
    expect(runCli("preview-check", relative(ROOT, noTitle), "--json").status).toBe(
      EXIT_CODE.success,
    );
  });

  it("filters document decoration diagnostics by the frames that actually select them", async () => {
    const source = await fixture(
      "preview-decoration-frames.tex",
      String.raw`%% style:begin
\deckbackground{missing-body.png}
\deckbackground[title]{missing-cover.png}
%% style:end
\begin{document}
\begin{frame}[label=cover]\titlepage\end{frame}
\begin{frame}[label=introduction]{Introduction}x\end{frame}
\end{document}`,
    );
    const body = runCli("preview-check", source.argvPath, "--frame", "introduction", "--json");
    expect(body.status).toBe(EXIT_CODE.lintError);
    expect(JSON.parse(body.stdout).diagnostics).toEqual([
      expect.objectContaining({ reference: "missing-body.png", frame: null, affectedFrames: [2] }),
    ]);
    const cover = runCli("preview-check", source.argvPath, "--frame", "cover", "--json");
    expect(cover.status).toBe(EXIT_CODE.lintError);
    expect(JSON.parse(cover.stdout).diagnostics).toEqual([
      expect.objectContaining({ reference: "missing-cover.png", frame: null, affectedFrames: [1] }),
    ]);

    const input = await readFile(source.path, "utf8");
    await writeFile(source.path, input.replace("\\deckbackground{missing-body.png}\n", ""));
    const cleanBody = runCli("preview-check", source.argvPath, "--frame", "introduction", "--json");
    expect(cleanBody.status).toBe(EXIT_CODE.success);
    expect(JSON.parse(cleanBody.stdout).diagnostics).toEqual([]);
  });

  it("prints expanded image references in human-readable output", async () => {
    const source = await fixture(
      "preview-human-reference.tex",
      String.raw`%% macros:begin
\newcommand{\pairimages}{\includegraphics{画像}\includegraphics{参照先}}
%% macros:end
\begin{document}\begin{frame}{Images}\pairimages\end{frame}\end{document}`,
    );
    const result = runCli("preview-check", source.argvPath);
    expect(result.status).toBe(EXIT_CODE.lintError);
    expect(result.stdout).toContain("画像: 画像");
    expect(result.stdout).toContain("画像: 参照先");
  });

  it("validates deckimage paths after macro expansion", async () => {
    const directory = await temporaryDirectory();
    await writeFile(`${directory}/available.png`, "exists");
    const source = `${directory}/canvas.tex`;
    await writeFile(
      source,
      String.raw`%% macros:begin
\newcommand{\asset}{available.png}
%% macros:end
\begin{document}\begin{frame}[label=canvas]{Canvas}\begin{deckcanvas}\deckimage[x=0,y=0,w=1]{\asset}\end{deckcanvas}\end{frame}\end{document}`,
    );
    expect(runCli("preview-check", relative(ROOT, source), "--json").status).toBe(
      EXIT_CODE.success,
    );
    const invalid = await readFile(source, "utf8");
    await writeFile(source, invalid.replace("available.png", "unsupported.svg"));
    const result = runCli("preview-check", relative(ROOT, source), "--json");
    expect(result.status).toBe(EXIT_CODE.lintError);
    expect(JSON.parse(result.stdout).diagnostics).toEqual([
      expect.objectContaining({ code: "L015", frame: { number: 1, label: "canvas" } }),
    ]);
  });
});

describe("deck outline", () => {
  it("展開せずに出現順のフレーム番号、label、タイトルを出力する", async () => {
    const source = await fixture(
      "outline.tex",
      deck(String.raw`\begin{frame}[label=intro]{Intro $x$}\end{frame}
\begin{frame}\end{frame}
\begin{frame}[label=raw,shrink=5]{Raw
  title}\includegraphics[label=figure]{chart.pdf}\end{frame}
\begin{frame}[label=   ,shrink=5]{No label}\end{frame}`),
    );
    const result = runCli("outline", source.argvPath);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(
      "1. [intro] Intro $x$\n2. [-] frame 2\n3. [raw] Raw title\n4. [-] No label\n",
    );

    const json = runCli("outline", source.argvPath, "--json");
    expect(json.status).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual({
      file: source.argvPath,
      frames: [
        { number: 1, label: "intro", title: "Intro $x$" },
        { number: 2, label: null, title: "frame 2" },
        { number: 3, label: "raw", title: "Raw title" },
        { number: 4, label: null, title: "No label" },
      ],
    });
  });

  it("preamble 内の frame 風のマクロ定義を frame として数えない", async () => {
    const source = await fixture(
      "preamble-frame.tex",
      String.raw`\documentclass{beamer}
\newcommand\preambleframe{\begin{frame}[label=preamble]}
\begin{document}
\begin{frame}[label=body]{Body}\end{frame}
\end{document}
`,
    );

    const result = runCli("outline", source.argvPath, "--json");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      file: source.argvPath,
      frames: [{ number: 1, label: "body", title: "Body" }],
    });
  });

  it("outline の frame address を snapshot compiler が解決できる", async () => {
    const source = await fixture(
      "outline-snapshot.tex",
      String.raw`\documentclass{beamer}
\newcommand\preambleframe{\begin{frame}[label=preamble]}
\newcommand\preambleend{\end{document}}
\begin{document}
\begin{frame}[label=body]{Body}\end{frame}
\end{document}
`,
    );
    const outlined = JSON.parse(runCli("outline", source.argvPath, "--json").stdout) as {
      frames: Array<{ label: string | null }>;
    };
    const [frame] = findDeckFrames(await readFile(source.path, "utf8"));
    const label = outlined.frames[0]?.label;
    if (frame === undefined || label === null || label === undefined)
      throw new Error("outline と compiler から frame address を取得できません");
    const output = `${await temporaryDirectory()}/snapshots`;
    let request: CompileDeckFramesRequest | undefined;
    const { code } = await snapshot(
      [source.argvPath, "-o", output, "--frame", label],
      async (value) => {
        request = value;
        return snapshotCompiled(
          snapshotFrame(frame.address.number, frame.address.label, [1]),
        ) as never;
      },
    );

    expect(frame.address).toEqual({ number: 1, label: "body" });
    expect(request?.frameSelectors).toEqual([{ kind: "label", value: "body" }]);
    expect(code).toBe(EXIT_CODE.success);
  });

  it("空デッキを成功として出力し、使用法と I/O エラーを既存形式で返す", async () => {
    const source = await fixture("empty.tex", deck(""));
    const empty = runCli("outline", source.argvPath, "--json");
    expect(empty.status).toBe(0);
    expect(JSON.parse(empty.stdout)).toEqual({ file: source.argvPath, frames: [] });

    const write = runCli("outline", source.argvPath, "--write", "--json");
    expect(write.status).toBe(3);
    expect(JSON.parse(write.stderr)).toEqual({
      error: { code: "E_USAGE", message: "outline は --write をサポートしません" },
    });
    const extra = runCli("outline", source.argvPath, "other.tex", "--json");
    expect(extra.status).toBe(3);
    expect(JSON.parse(extra.stderr)).toEqual({
      error: { code: "E_USAGE", message: "outline にはファイルを 1 つ指定してください" },
    });
    const absent = runCli("outline", "--json");
    expect(absent.status).toBe(3);
    expect(JSON.parse(absent.stderr)).toEqual({
      error: { code: "E_USAGE", message: "outline にはファイルを 1 つ指定してください" },
    });
    const unknown = runCli("outline", source.argvPath, "--unknown", "--json");
    expect(unknown.status).toBe(3);
    expect(JSON.parse(unknown.stderr).error.code).toBe("E_USAGE");
    const missing = runCli("outline", "missing.tex", "--json");
    expect(missing.status).toBe(3);
    expect(JSON.parse(missing.stderr).error.code).toBe("E_IO");
  });
});

type SnapshotFrame = {
  address: { number: number; label: string | null };
  span: { start: number; end: number };
  images: { page: number; png: Uint8Array; width: number; height: number }[];
};

function snapshotFrame(
  number: number,
  label: string | null,
  pages: readonly number[],
): SnapshotFrame {
  return {
    address: { number, label },
    span: { start: number, end: number + 1 },
    images: pages.map((page) => ({
      page,
      png: new Uint8Array([number, page]),
      width: 100 + page,
      height: 200 + number,
    })),
  };
}

function snapshotCompiled(...frames: SnapshotFrame[]) {
  return { engineVersion: "1.0", warnings: [], layoutDiagnostics: [], frames };
}

/** Runs `deck snapshot` in-process and returns its exit code together with both streams. */
async function snapshot(
  argv: readonly string[],
  compiled:
    | ReturnType<typeof snapshotCompiled>
    | ((request: CompileDeckFramesRequest) => Promise<never>),
  dependencies: Omit<CliDependencies, "compileDeckFrames"> = {},
  observeStdout?: () => void,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => {
    observeStdout?.();
    return true;
  });
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    const code = await run(["snapshot", ...argv], {
      ...dependencies,
      compileDeckFrames:
        typeof compiled === "function"
          ? compiled
          : async (request) => {
              const selector = request.frameSelectors?.[0];
              if (selector === undefined) return compiled as never;
              const matches = compiled.frames.filter((frame) =>
                selector.kind === "number"
                  ? frame.address.number === selector.value
                  : frame.address.label === selector.value,
              );
              if (matches.length !== 1)
                throw Object.assign(
                  new Error(`指定された frame selector が不正です: ${selector.value}`),
                  { code: "E_INPUT" },
                );
              return {
                ...compiled,
                frames: compiled.frames.map((frame) =>
                  frame === matches[0] ? frame : { ...frame, images: [] },
                ),
              } as never;
            },
    });
    const text = (spy: typeof stdout) => spy.mock.calls.map((call) => String(call[0])).join("");
    return { code, stdout: text(stdout), stderr: text(stderr) };
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
}

describe("deck snapshot", () => {
  it("parses output, frame and tectonic options and rejects unsafe extras", () => {
    expect(
      parseSnapshotArgs(["talk.tex", "-o", "images", "--frame", "label:intro", "--json"]),
    ).toMatchObject({
      input: "talk.tex",
      output: "images",
      frame: "label:intro",
      json: true,
      error: undefined,
    });
    expect(parseSnapshotArgs(["talk.tex", "-o", "one", "--output", "two"])).toMatchObject({
      error: expect.stringContaining("重複"),
    });
    expect(parseSnapshotArgs(["talk.tex", "-o", "out", "--write"])).toMatchObject({
      error: expect.stringContaining("不明"),
    });
  });

  it("emits exactly the documented success JSON and no extra field", async () => {
    const output = `${await temporaryDirectory()}/snapshots`;
    const { code, stdout, stderr } = await snapshot(
      ["talk.tex", "-o", output, "--json"],
      snapshotCompiled(
        snapshotFrame(1, "intro", [1, 2]),
        snapshotFrame(2, null, [3]),
        snapshotFrame(3, "empty", []),
      ),
    );
    expect(stderr).toBe("");
    expect(code).toBe(EXIT_CODE.success);
    expect(JSON.parse(stdout)).toEqual({
      file: "talk.tex",
      output,
      frames: [
        {
          number: 1,
          label: "intro",
          images: [
            { page: 1, file: "frame-000001-page-000001.png", width: 101, height: 201, bytes: 2 },
            { page: 2, file: "frame-000001-page-000002.png", width: 102, height: 201, bytes: 2 },
          ],
        },
        {
          number: 2,
          label: null,
          images: [
            { page: 3, file: "frame-000002-page-000003.png", width: 103, height: 202, bytes: 2 },
          ],
        },
        { number: 3, label: "empty", images: [] },
      ],
      engine: { name: "tectonic", version: "1.0" },
    });
    await expect(readFile(`${output}/frame-000001-page-000002.png`)).resolves.toEqual(
      Buffer.from([1, 2]),
    );
    await expect(readFile(`${output}/frame-000002-page-000003.png`)).resolves.toEqual(
      Buffer.from([2, 3]),
    );
    // A persistent marker is the only completion signal; consumers ignore it after checking it.
    expect((await readdir(output)).sort()).toEqual([
      ".deck-snapshot-complete",
      "frame-000001-page-000001.png",
      "frame-000001-page-000002.png",
      "frame-000002-page-000003.png",
    ]);
  });

  it("prints one line per image and includes the frame label when present", async () => {
    const output = `${await temporaryDirectory()}/snapshots`;
    const { code, stdout } = await snapshot(
      ["talk.tex", "-o", output],
      snapshotCompiled(
        snapshotFrame(1, "intro", [1, 2]),
        snapshotFrame(3, null, [1]),
        snapshotFrame(4, "結果", [7]),
      ),
    );
    expect(code).toBe(EXIT_CODE.success);
    expect(stdout.split("\n")).toEqual([
      `talk.tex: frame 1 (intro) page 1 -> ${join(output, "frame-000001-page-000001.png")}`,
      `talk.tex: frame 1 (intro) page 2 -> ${join(output, "frame-000001-page-000002.png")}`,
      `talk.tex: frame 3 page 1 -> ${join(output, "frame-000003-page-000001.png")}`,
      `talk.tex: frame 4 (結果) page 7 -> ${join(output, "frame-000004-page-000007.png")}`,
      "",
    ]);
  });

  it("creates the complete marker before emitting a successful result", async () => {
    const output = `${await temporaryDirectory()}/snapshots`;
    let markedWhenReported = false;
    const { code } = await snapshot(
      ["talk.tex", "-o", output, "--json"],
      snapshotCompiled(snapshotFrame(1, "intro", [1])),
      {},
      () => {
        markedWhenReported = existsSync(`${output}/.deck-snapshot-complete`);
      },
    );
    expect(code).toBe(EXIT_CODE.success);
    expect(markedWhenReported).toBe(true);
  });

  it("does not publish the complete marker until every PNG is written", async () => {
    const output = `${await temporaryDirectory()}/snapshots`;
    const listings: string[][] = [];
    // Reading `png` is the last thing that happens before each file is written.
    const image = (page: number) => ({
      page,
      width: 1,
      height: 1,
      get png() {
        listings.push(readdirSync(output).sort());
        return new Uint8Array([page]);
      },
    });
    const { code } = await snapshot(["talk.tex", "-o", output], {
      engineVersion: "1.0",
      warnings: [],
      layoutDiagnostics: [],
      frames: [
        {
          address: { number: 1, label: "intro" },
          span: { start: 0, end: 1 },
          images: [image(1), image(2)],
        },
      ],
    } as never);
    expect(code).toBe(EXIT_CODE.success);
    expect(listings).toEqual([[], ["frame-000001-page-000001.png"]]);
    expect((await readdir(output)).sort()).toEqual([
      ".deck-snapshot-complete",
      "frame-000001-page-000001.png",
      "frame-000001-page-000002.png",
    ]);
  });

  it("rejects an existing directory and leaves its contents untouched", async () => {
    const output = `${await temporaryDirectory()}/snapshots`;
    await mkdir(output);
    await writeFile(`${output}/keep.txt`, "keep\n", "utf8");
    const { code, stderr } = await snapshot(
      ["talk.tex", "-o", output, "--json"],
      snapshotCompiled(snapshotFrame(1, "intro", [1])),
    );
    expect(code).toBe(EXIT_CODE.operationalFailure);
    expect(JSON.parse(stderr).error.code).toBe("E_OUTPUT_EXISTS");
    expect(await readdir(output)).toEqual(["keep.txt"]);
    await expect(readFile(`${output}/keep.txt`, "utf8")).resolves.toBe("keep\n");
  });

  it("rejects a regular file and a broken symlink as an existing output", async () => {
    const directory = await temporaryDirectory();
    const file = `${directory}/file`;
    await writeFile(file, "content\n", "utf8");
    const dangling = `${directory}/dangling`;
    const absent = `${directory}/absent`;
    await mkdir(absent);
    await symlinkDirectory(absent, dangling);
    await rm(absent, { recursive: true });
    for (const path of [file, dangling]) {
      const { code, stderr } = await snapshot(
        ["talk.tex", "-o", path, "--json"],
        snapshotCompiled(snapshotFrame(1, "intro", [1])),
      );
      expect(code).toBe(EXIT_CODE.operationalFailure);
      expect(JSON.parse(stderr).error.code).toBe("E_OUTPUT_EXISTS");
    }
    await expect(readFile(file, "utf8")).resolves.toBe("content\n");
    expect((await lstat(dangling)).isSymbolicLink()).toBe(true);
  });

  it("reports E_IO when the parent is missing or is a regular file", async () => {
    const directory = await temporaryDirectory();
    await writeFile(`${directory}/notadir`, "x", "utf8");
    for (const output of [`${directory}/absent/snapshots`, `${directory}/notadir/snapshots`]) {
      const { code, stderr } = await snapshot(
        ["talk.tex", "-o", output, "--json"],
        snapshotCompiled(snapshotFrame(1, "intro", [1])),
      );
      expect(code).toBe(EXIT_CODE.operationalFailure);
      expect(JSON.parse(stderr).error.code).toBe("E_IO");
      await expect(stat(output)).rejects.toThrow();
    }
  });

  it("allows a symlink to a directory as the output parent", async () => {
    const directory = await temporaryDirectory();
    const parent = `${directory}/output-parent`;
    await symlinkDirectory(directory, parent);
    const output = `${parent}/snapshots`;
    const { code, stderr } = await snapshot(
      ["talk.tex", "-o", output],
      snapshotCompiled(snapshotFrame(1, "intro", [1])),
    );
    expect(code).toBe(EXIT_CODE.success);
    expect(stderr).toBe("");
    expect((await stat(output)).isDirectory()).toBe(true);
    expect((await lstat(parent)).isSymbolicLink()).toBe(true);
  });

  it("cleans up its reserved directory after its parent symlink is retargeted", async () => {
    const directory = await temporaryDirectory();
    const firstParent = `${directory}/first`;
    const secondParent = `${directory}/second`;
    const parent = `${directory}/output-parent`;
    await mkdir(firstParent);
    await mkdir(secondParent);
    await mkdir(`${secondParent}/snapshots`);
    await writeFile(`${secondParent}/snapshots/keep.txt`, "keep\n", "utf8");
    await symlinkDirectory(firstParent, parent);
    const output = `${parent}/snapshots`;
    let retargeted = false;
    const image = (page: number) => ({
      page,
      width: 1,
      height: 1,
      get png() {
        if (!retargeted) {
          removeDirectoryLink(parent);
          symlinkDirectorySync(secondParent, parent);
          retargeted = true;
        }
        return new Uint8Array([page]);
      },
    });
    const { code, stderr } = await snapshot(["talk.tex", "-o", output, "--json"], {
      engineVersion: "1.0",
      warnings: [],
      layoutDiagnostics: [],
      frames: [
        {
          address: { number: 1, label: "intro" },
          span: { start: 0, end: 1 },
          images: [image(1), image(1)],
        },
      ],
    } as never);
    expect(code).toBe(EXIT_CODE.operationalFailure);
    expect(JSON.parse(stderr).error.code).toBe("E_IO");
    await expect(stat(`${firstParent}/snapshots`)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(`${secondParent}/snapshots/keep.txt`, "utf8")).resolves.toBe("keep\n");
    await expect(readFile(join(output, "keep.txt"), "utf8")).resolves.toBe("keep\n");
  });

  it("removes the directory it created when a PNG write fails", async () => {
    const output = `${await temporaryDirectory()}/snapshots`;
    // Two images sharing frame and page collide on the exclusive write of the second file.
    const { code, stderr } = await snapshot(
      ["talk.tex", "-o", output, "--json"],
      snapshotCompiled(snapshotFrame(1, "intro", [1, 1])),
    );
    expect(code).toBe(EXIT_CODE.operationalFailure);
    expect(JSON.parse(stderr).error.code).toBe("E_IO");
    await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("removes the directory it created when publishing the complete marker fails", async () => {
    const output = `${await temporaryDirectory()}/snapshots`;
    const { code, stderr } = await snapshot(
      ["talk.tex", "-o", output, "--json"],
      snapshotCompiled(snapshotFrame(1, "intro", [1])),
      {
        writeSnapshotFile: async (path, data) => {
          if (basename(path) === ".deck-snapshot-complete")
            throw Object.assign(new Error("complete marker を作成できません"), { code: "EIO" });
          await writeFile(path, data, { flag: "wx" });
        },
      },
    );
    expect(code).toBe(EXIT_CODE.operationalFailure);
    expect(JSON.parse(stderr).error.code).toBe("E_IO");
    await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("leaves an unmarked directory behind when cleanup fails without masking the original error", async () => {
    const output = `${await temporaryDirectory()}/snapshots`;
    const { code, stderr } = await snapshot(
      ["talk.tex", "-o", output, "--json"],
      snapshotCompiled(snapshotFrame(1, "intro", [1, 1])),
      { cleanupSnapshotDirectory: async () => Promise.reject(new Error("cleanup failed")) },
    );
    expect(code).toBe(EXIT_CODE.operationalFailure);
    expect(JSON.parse(stderr).error.code).toBe("E_IO");
    expect((await readdir(output)).sort()).toEqual(["frame-000001-page-000001.png"]);
    await expect(stat(`${output}/.deck-snapshot-complete`)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("creates no directory when compilation or rasterization fails", async () => {
    const output = `${await temporaryDirectory()}/snapshots`;
    const { code, stderr } = await snapshot(["talk.tex", "-o", output, "--json"], async () => {
      throw Object.assign(new Error("rasterize に失敗しました"), { code: "E_RASTERIZE" });
    });
    expect(code).toBe(EXIT_CODE.operationalFailure);
    expect(JSON.parse(stderr).error).toEqual({
      code: "E_RASTERIZE",
      message: "rasterize に失敗しました",
    });
    await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports E_COMPILE and creates no directory when no page is selected", async () => {
    const output = `${await temporaryDirectory()}/snapshots`;
    const { code, stderr } = await snapshot(
      ["talk.tex", "-o", output, "--json"],
      snapshotCompiled(snapshotFrame(1, "intro", [])),
    );
    expect(code).toBe(EXIT_CODE.operationalFailure);
    expect(JSON.parse(stderr).error.code).toBe("E_COMPILE");
    await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("uses a label selector for a multiline frame label and reports unknown error codes as E_INTERNAL", async () => {
    const output = `${await temporaryDirectory()}/snapshots`;
    let request: CompileDeckFramesRequest | undefined;
    const { code, stderr } = await snapshot(
      ["talk.tex", "-o", output, "--frame", "multi-line", "--json"],
      async (value) => {
        request = value;
        throw Object.assign(new Error("unexpected"), { code: "E_UNEXPECTED" });
      },
    );
    expect(code).toBe(EXIT_CODE.operationalFailure);
    expect(JSON.parse(stderr)).toMatchObject({ error: { code: "E_INTERNAL" } });
    expect(request?.frameSelectors).toEqual([{ kind: "label", value: "multi-line" }]);
  });

  it("keeps published PNGs and marker when stdout reporting throws", async () => {
    const output = `${await temporaryDirectory()}/snapshots`;
    const { code } = await snapshot(
      ["talk.tex", "-o", output, "--json"],
      snapshotCompiled(snapshotFrame(1, "intro", [1])),
      {},
      () => {
        throw new Error("stdout failed");
      },
    );
    expect(code).toBe(EXIT_CODE.operationalFailure);
    expect((await readdir(output)).sort()).toEqual([
      ".deck-snapshot-complete",
      "frame-000001-page-000001.png",
    ]);
  });

  it("resolves every selector form and rejects ambiguous ones with E_INPUT", async () => {
    const compiled = snapshotCompiled(
      snapshotFrame(1, "intro", [1]),
      snapshotFrame(2, "42", [2]),
      snapshotFrame(3, "dup", [3]),
      snapshotFrame(4, "dup", [4]),
      snapshotFrame(7, "seven", [7]),
    );
    for (const [frame, line, file] of [
      ["2", "frame 2 (42) page 2", "frame-000002-page-000002.png"],
      ["intro", "frame 1 (intro) page 1", "frame-000001-page-000001.png"],
      ["label:intro", "frame 1 (intro) page 1", "frame-000001-page-000001.png"],
      ["label:42", "frame 2 (42) page 2", "frame-000002-page-000002.png"],
      ["007", "frame 7 (seven) page 7", "frame-000007-page-000007.png"],
    ] as const) {
      const output = `${await temporaryDirectory()}/snapshots`;
      const { code, stdout } = await snapshot(
        ["talk.tex", "-o", output, "--frame", frame],
        compiled,
      );
      expect(code).toBe(EXIT_CODE.success);
      expect(stdout).toBe(`talk.tex: ${line} -> ${join(output, file)}\n`);
      expect((await readdir(output)).sort()).toEqual([".deck-snapshot-complete", file]);
    }
    for (const [frame, message] of [
      ["0", "指定された frame selector が不正です: 0"],
      ["9", "指定された frame selector が不正です: 9"],
      ["label:absent", "指定された frame selector が不正です: absent"],
      ["dup", "指定された frame selector が不正です: dup"],
    ] as const) {
      const output = `${await temporaryDirectory()}/snapshots`;
      const { code, stderr } = await snapshot(
        ["talk.tex", "-o", output, "--frame", frame, "--json"],
        compiled,
      );
      expect(code).toBe(EXIT_CODE.operationalFailure);
      expect(JSON.parse(stderr).error).toEqual({ code: "E_INPUT", message });
      await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });
});

describe("deck verify", () => {
  it("removes only its own unfinished staged report and leaves an existing report alone", async () => {
    const output = join(await temporaryDirectory(), "verify.json");
    const writeFailure = new Error("disk full");
    await expect(
      writeVerificationReport(output, "partial", undefined, async () => {
        throw writeFailure;
      }),
    ).rejects.toBe(writeFailure);
    await expect(stat(output)).rejects.toMatchObject({ code: "ENOENT" });
    await writeVerificationReport(output, "complete");
    expect(await readFile(output, "utf8")).toBe("complete");

    const existing = join(await temporaryDirectory(), "existing.json");
    await writeFile(existing, "keep", "utf8");
    await expect(writeVerificationReport(existing, "replacement")).rejects.toMatchObject({
      code: "EEXIST",
    });
    expect(await readFile(existing, "utf8")).toBe("keep");
  });

  it("publishes from the canonical parent and never replaces a raced report", async () => {
    const root = await temporaryDirectory();
    const first = join(root, "first");
    const second = join(root, "second");
    await mkdir(first);
    await mkdir(second);
    const alias = join(root, "report-parent");
    await symlinkDirectory(first, alias);
    const output = join(alias, "verify.json");
    let absentBeforeHook = false;
    await writeVerificationReport(output, "published", undefined, async () => {
      await expect(stat(join(first, "verify.json"))).rejects.toMatchObject({ code: "ENOENT" });
      absentBeforeHook = true;
    });
    expect(absentBeforeHook).toBe(true);
    expect(await readFile(join(first, "verify.json"), "utf8")).toBe("published");

    const switched = join(alias, "switched.json");
    await writeFile(join(second, "switched.json"), "keep", "utf8");
    const writeFailure = new Error("hook failure");
    await expect(
      writeVerificationReport(switched, "stale", undefined, async () => {
        removeDirectoryLink(alias);
        await symlinkDirectory(second, alias);
        throw writeFailure;
      }),
    ).rejects.toBe(writeFailure);
    await expect(stat(join(first, "switched.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(second, "switched.json"), "utf8")).toBe("keep");
    expect(await readdir(first)).toEqual(["verify.json"]);

    const raced = join(first, "raced.json");
    await expect(
      writeVerificationReport(raced, "loser", undefined, async () => {
        await writeFile(raced, "winner", { flag: "wx" });
      }),
    ).rejects.toMatchObject({ code: "EEXIST" });
    expect(await readFile(raced, "utf8")).toBe("winner");
    expect(await readdir(first)).toEqual(["raced.json", "verify.json"]);
  });

  it("reports the committed canonical report path after its lexical parent is retargeted", async () => {
    const root = await temporaryDirectory();
    const first = join(root, "first");
    const second = join(root, "second");
    await mkdir(first);
    await mkdir(second);
    const alias = join(root, "report-parent");
    await symlinkDirectory(first, alias);
    const source = await fixture(
      "verify-canonical-report.tex",
      String.raw`\begin{document}\begin{frame}{One}valid\end{frame}\end{document}`,
    );
    const report = join(alias, "verify.json");
    await writeFile(join(second, "verify.json"), "keep", "utf8");
    const compileDeckFrames: NonNullable<CliDependencies["compileDeckFrames"]> = async () => ({
      engineVersion: "test",
      frames: [],
      warnings: [],
      layoutDiagnostics: [],
    });
    const publishReport: NonNullable<CliDependencies["writeVerificationReport"]> = async (
      output,
      contents,
      afterWrite,
    ) =>
      writeVerificationReport(output, contents, undefined, async () => {
        removeDirectoryLink(alias);
        await symlinkDirectory(second, alias);
        await afterWrite?.();
      });
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(
        await run(["verify", source.path, "--report", report, "--json"], {
          compileDeckFrames,
          writeVerificationReport: publishReport,
        }),
      ).toBe(EXIT_CODE.lintWarning);
      const expected = join(await realpath(first), "verify.json");
      expect(JSON.parse(String(stdout.mock.calls[0]?.[0])).report).toEqual({
        output: expected,
        status: "completed",
      });
      expect(JSON.parse(await readFile(expected, "utf8")).report).toEqual({
        output: expected,
        status: "completed",
      });
      expect(await readFile(join(second, "verify.json"), "utf8")).toBe("keep");
    } finally {
      stdout.mockRestore();
    }
  });

  it("keeps an unavailable layout reason compact and writes the full command outputs to its report", async () => {
    const source = await fixture(
      "verify.tex",
      String.raw`\begin{document}\begin{frame}[label=one]{One}A\end{frame}\end{document}`,
    );
    const report = join(await temporaryDirectory(), "verify.json");
    const message = `browser process stopped\n${"long diagnostics ".repeat(50)}`;
    const inspectSavedPreview: NonNullable<CliDependencies["inspectSavedPreview"]> = async () => ({
      status: "unavailable",
      message,
      findings: [],
    });
    const compileDeckFrames: NonNullable<CliDependencies["compileDeckFrames"]> = async () => ({
      engineVersion: "test",
      frames: [],
      warnings: [],
      layoutDiagnostics: [],
    });
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(
        await run(["verify", source.path, "--layout", "--report", report, "--json"], {
          inspectSavedPreview,
          compileDeckFrames,
        }),
      ).toBe(EXIT_CODE.operationalFailure);
      const compact = JSON.parse(String(stdout.mock.calls[0]?.[0]));
      expect(compact.checks).toContainEqual({
        name: "preview",
        status: "unavailable",
        exitCode: 3,
      });
      expect(compact.previewChecks).toContainEqual({
        name: "layout",
        status: "unavailable",
        scope: "html-without-fragments",
        message: message.replace("\n", " ").slice(0, 240),
      });
      expect(compact.visual).toEqual({ status: "unreviewed", browserRequested: true });
      const details = JSON.parse(await readFile(report, "utf8"));
      expect(details.details.preview.stdout.checks).toContainEqual({
        name: "layout",
        status: "unavailable",
        scope: "html-without-fragments",
        message,
      });
    } finally {
      stdout.mockRestore();
    }
  });

  it("keeps the TeX error code and lint diagnostic while omitting the long log from stdout", async () => {
    const source = join(ROOT, "fixtures/validation-review/missing.slide.tex");
    const report = join(await temporaryDirectory(), "verify.json");
    const log = `Missing image\n${"XeTeX output ".repeat(100)}`;
    const compileDeckFrames = async () => {
      throw new PdfExportError("E_COMPILE", log, undefined, { texFailed: true });
    };
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(
        await run(["verify", source, "--report", report, "--json"], { compileDeckFrames }),
      ).toBe(2);
      const output = String(stdout.mock.calls[0]?.[0]);
      const compact = JSON.parse(output);
      expect(compact.checks).toContainEqual({
        name: "check",
        status: "unavailable",
        exitCode: 2,
        error: { code: "E_COMPILE", message: log.replace("\n", " ").slice(0, 240) },
      });
      expect(compact.diagnostics).toContainEqual({
        check: "check",
        severity: "error",
        code: "L004",
        location: { line: 8, column: 3 },
      });
      expect(compact.visual).toEqual({ status: "unreviewed", browserRequested: false });
      expect(output).not.toContain("XeTeX output ".repeat(30));
      const details = JSON.parse(await readFile(report, "utf8"));
      expect(details.details.check.stderr.error.message).toBe(log);
    } finally {
      stdout.mockRestore();
    }
  });

  it("rejects a stale verification when the input changes during compilation", async () => {
    const source = await fixture(
      "verify-revision.tex",
      String.raw`\begin{document}\begin{frame}{Before}valid\end{frame}\end{document}`,
    );
    const report = join(await temporaryDirectory(), "verify.json");
    const compileDeckFrames: NonNullable<CliDependencies["compileDeckFrames"]> = async () => {
      await writeFile(source.path, String.raw`\begin{document}\begin{frame}{After}`, "utf8");
      return { engineVersion: "test", frames: [], warnings: [], layoutDiagnostics: [] };
    };
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(
        await run(["verify", source.path, "--report", report, "--json"], { compileDeckFrames }),
      ).toBe(EXIT_CODE.operationalFailure);
      expect(JSON.parse(String(stderr.mock.calls[0]?.[0]))).toEqual({
        error: { code: "E_IO", message: expect.stringContaining("検証中に入力が変更されました") },
      });
      await expect(stat(report)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      stderr.mockRestore();
    }
  });

  it("rejects a stale verification when a literal local package changes during compilation", async () => {
    const source = await fixture(
      "verify-package.tex",
      String.raw`\documentclass{beamer}\usepackage{local-style}\begin{document}\begin{frame}{Before}valid\end{frame}\end{document}`,
    );
    const localStyle = join(dirname(source.path), "local-style.sty");
    await writeFile(localStyle, "\\ProvidesPackage{local-style}\n", "utf8");
    const compileDeckFrames: NonNullable<CliDependencies["compileDeckFrames"]> = async () => {
      await writeFile(localStyle, "\\ProvidesPackage{local-style}\n% changed\n", "utf8");
      return { engineVersion: "test", frames: [], warnings: [], layoutDiagnostics: [] };
    };
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(await run(["verify", source.path], { compileDeckFrames })).toBe(
        EXIT_CODE.operationalFailure,
      );
      expect(String(stderr.mock.calls[0]?.[0])).toContain("検証中に入力が変更されました");
    } finally {
      stderr.mockRestore();
    }
  });

  it.each([
    [
      "an extensionless filename after comment trivia",
      " % a comment before the literal filename\nlocal-extra",
      "local-extra.tex",
    ],
    ["a quoted filename", ' "extra file.tex"', "extra file.tex"],
    ["a quoted filename segment with a suffix", ' "extra file".ltx', "extra file.ltx"],
    ["a filename continued across a comment", " ex% split\ntra.tex", "extra.tex"],
  ])("rejects a stale verification when an unbraced input uses %s", async (_case, input, filename) => {
    const source = await fixture(
      "verify-unbraced-input.tex",
      `\\documentclass{beamer}\\input${input}\\begin{document}\\begin{frame}{Before}valid\\end{frame}\\end{document}`,
    );
    const extra = join(dirname(source.path), filename);
    const compileDeckFrames: NonNullable<CliDependencies["compileDeckFrames"]> = async () => {
      await writeFile(extra, "% created while compiling\n", "utf8");
      return { engineVersion: "test", frames: [], warnings: [], layoutDiagnostics: [] };
    };
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(await run(["verify", source.path], { compileDeckFrames })).toBe(
        EXIT_CODE.operationalFailure,
      );
      expect(String(stderr.mock.calls[0]?.[0])).toContain("検証中に入力が変更されました");
    } finally {
      stderr.mockRestore();
    }
  });

  it.each([
    [String.raw`\input{slides.shared}`, "slides.shared.tex"],
    [String.raw`\input slides.shared`, "slides.shared.tex"],
    [String.raw`\input{slides.tex}`, "slides.tex.tex"],
  ])(
    "tracks the .tex fallback for %s when the input changes during compilation",
    async (input, filename) => {
      const source = await fixture(
        "verify-dotted-input.tex",
        `\\documentclass{beamer}\n%% deck-source-version: 1\n${input}\n\\begin{document}\n\\begin{frame}{One}Valid\\end{frame}\n\\end{document}\n`,
      );
      const dependency = join(dirname(source.path), filename);
      const report = join(dirname(source.path), "verify.json");
      await writeFile(dependency, "% valid local input\n", "utf8");
      const realCompile = process.env.TECTONIC_INTEGRATION === "1";
      const compileThenSave: NonNullable<CliDependencies["compileDeckFrames"]> = async (
        request,
      ) => {
        const result = realCompile
          ? await compileDeckFrames(request)
          : { engineVersion: "test", frames: [], warnings: [], layoutDiagnostics: [] };
        await writeFile(
          dependency,
          "% changed local input\n\\undefinedVerifyTestCommand\n",
          "utf8",
        );
        return result;
      };
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      try {
        expect(
          await run(["verify", source.path, "--report", report, "--json"], {
            compileDeckFrames: compileThenSave,
          }),
        ).toBe(EXIT_CODE.operationalFailure);
        expect(JSON.parse(String(stderr.mock.calls[0]?.[0])).error).toMatchObject({
          code: "E_IO",
          message: expect.stringContaining("検証中に入力が変更されました"),
        });
        expect(stdout).not.toHaveBeenCalled();
        await expect(stat(report)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        stdout.mockRestore();
        stderr.mockRestore();
      }
      if (realCompile) {
        const checked = runCli("check", source.path, "--json");
        expect(checked.status).toBe(EXIT_CODE.operationalFailure);
        expect(JSON.parse(checked.stderr).error).toMatchObject({
          code: "E_COMPILE",
          message: expect.stringContaining("Undefined control sequence"),
        });
      }
    },
    15_000,
  );

  it("rejects a stale verification when a nested theme dependency changes during compilation", async () => {
    const source = await fixture(
      "verify-theme.tex",
      String.raw`\documentclass{beamer}\usetheme{local}\begin{document}\begin{frame}{Before}valid\end{frame}\end{document}`,
    );
    const theme = join(dirname(source.path), "beamerthemelocal.sty");
    const nested = join(dirname(source.path), "nested-style.sty");
    await writeFile(theme, "\\RequirePackage{nested-style}\n", "utf8");
    await writeFile(nested, "\\ProvidesPackage{nested-style}\n", "utf8");
    const compileDeckFrames: NonNullable<CliDependencies["compileDeckFrames"]> = async () => {
      await writeFile(nested, "\\ProvidesPackage{nested-style}\n% changed\n", "utf8");
      return { engineVersion: "test", frames: [], warnings: [], layoutDiagnostics: [] };
    };
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(await run(["verify", source.path], { compileDeckFrames })).toBe(
        EXIT_CODE.operationalFailure,
      );
      expect(String(stderr.mock.calls[0]?.[0])).toContain("検証中に入力が変更されました");
    } finally {
      stderr.mockRestore();
    }
  });

  it("rejects a save that changes while publishing its report", async () => {
    const source = await fixture(
      "verify-report-revision.tex",
      String.raw`\begin{document}\begin{frame}{Before}valid\end{frame}\end{document}`,
    );
    const report = join(await temporaryDirectory(), "verify.json");
    const compileDeckFrames: NonNullable<CliDependencies["compileDeckFrames"]> = async () => ({
      engineVersion: "test",
      frames: [],
      warnings: [],
      layoutDiagnostics: [],
    });
    const writeVerificationReport: NonNullable<CliDependencies["writeVerificationReport"]> = async (
      _output,
      _contents,
      afterWrite,
    ) => {
      await writeFile(source.path, String.raw`\begin{document}\begin{frame}{After}`, "utf8");
      await afterWrite?.();
      return resolve(_output);
    };
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(
        await run(["verify", source.path, "--report", report, "--json"], {
          compileDeckFrames,
          writeVerificationReport,
        }),
      ).toBe(EXIT_CODE.operationalFailure);
      expect(JSON.parse(String(stderr.mock.calls[0]?.[0]))).toMatchObject({
        error: { code: "E_IO", message: expect.stringContaining("検証中に入力が変更されました") },
      });
      await expect(stat(report)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      stderr.mockRestore();
    }
  });

  it("keeps diagnostics in stdout when report publication fails", async () => {
    const source = join(ROOT, "fixtures/validation-review/missing.slide.tex");
    const report = join(await temporaryDirectory(), "missing-parent", "verify.json");
    const compileDeckFrames: NonNullable<CliDependencies["compileDeckFrames"]> = async () => ({
      engineVersion: "test",
      frames: [],
      warnings: [],
      layoutDiagnostics: [],
    });
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(
        await run(["verify", source, "--report", report, "--json"], { compileDeckFrames }),
      ).toBe(EXIT_CODE.operationalFailure);
      const summary = JSON.parse(String(stdout.mock.calls[0]?.[0]));
      expect(summary).toMatchObject({
        exitCode: EXIT_CODE.operationalFailure,
        report: { output: report, status: "unavailable" },
      });
      expect(summary.diagnostics).toContainEqual(
        expect.objectContaining({ check: "lint", code: "L004", severity: "error" }),
      );
      expect(JSON.parse(String(stderr.mock.calls[0]?.[0]))).toMatchObject({
        error: { code: "E_IO" },
      });
      await expect(stat(report)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  });

  it("uses source lines in the human summary when a check diagnostic has no location", async () => {
    const source = await fixture(
      "verify-lines.tex",
      String.raw`\begin{document}\begin{frame}{One}valid\end{frame}\end{document}`,
    );
    const compileDeckFrames: NonNullable<CliDependencies["compileDeckFrames"]> = async () => ({
      engineVersion: "test",
      frames: [],
      warnings: [
        {
          kind: "overfull-hbox" as const,
          message: "Overfull",
          excessPt: 2,
          frame: null,
          sourceLines: { start: 5, end: 6 },
        },
      ],
      layoutDiagnostics: [],
    });
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(await run(["verify", source.path], { compileDeckFrames })).toBe(EXIT_CODE.lintWarning);
      expect(stdout.mock.calls.map(([value]) => String(value)).join("")).toContain(
        "check warning overfull-hbox 5-6",
      );
    } finally {
      stdout.mockRestore();
    }
  });
});

describe("deck check", () => {
  it("accepts options in either position and rejects duplicate, missing, extra, and write options", () => {
    expect(parseCheckArgs(["talk.tex", "--tectonic", "/opt/tectonic", "--json"])).toEqual({
      input: "talk.tex",
      tectonic: "/opt/tectonic",
      json: true,
      write: false,
      error: undefined,
    });
    expect(parseCheckArgs(["--json", "--tectonic", "/opt/tectonic", "talk.tex"])).toMatchObject({
      input: "talk.tex",
      tectonic: "/opt/tectonic",
      json: true,
    });
    for (const argv of [
      ["talk.tex", "--json", "--json"],
      ["talk.tex", "--tectonic"],
      ["talk.tex", "other.tex"],
      ["talk.tex", "--unknown"],
      [],
    ]) {
      expect(parseCheckArgs(argv).error).toBeDefined();
    }
    expect(parseCheckArgs(["talk.tex", "--write"])).toMatchObject({ write: true });
  });

  it("combines lint, compile, and layout diagnostics without writing the input", async () => {
    const source = await fixture(
      "check.tex",
      deck(String.raw`\begin{frame}[label=canvas]{Canvas}
\begin{deckcanvas}
\begin{decktext}[x=0.8,y=1,w=0.3,size=normal]text\end{decktext}
\end{deckcanvas}
\end{frame}`),
    );
    const original = await readFile(source.path, "utf8");
    const frameStart = original.indexOf("\\begin{frame}");
    const frameEnd = original.indexOf("\\end{frame}") + "\\end{frame}".length;
    const compiler = vi.fn(async () => {
      return {
        engineVersion: "0.16.0",
        frames: [
          {
            address: { number: 1, label: "canvas" },
            span: { start: frameStart, end: frameEnd },
            images: [],
          },
        ],
        warnings: [
          {
            kind: "overfull-hbox" as const,
            message: "Overfull \\hbox (2pt too wide)",
            excessPt: 2,
            frame: { number: 1, label: "canvas" },
            sourceLines: { start: 5, end: 6 },
          },
          {
            kind: "overfull-vbox" as const,
            message: "Overfull \\vbox (1pt too high)",
            excessPt: 1,
            frame: null,
            sourceLines: null,
          },
        ],
        layoutDiagnostics: [
          {
            kind: "canvas-overflow" as const,
            severity: "warning" as const,
            frame: { number: 1, label: "canvas" },
            message: "本文領域からはみ出しています",
            geometry: {
              frame: { number: 1, label: "canvas" },
              page: 1,
              kind: "text" as const,
              x: 1,
              y: 2,
              width: 3,
              height: 4,
            },
          },
          {
            kind: "canvas-overlap" as const,
            severity: "info" as const,
            frame: { number: 1, label: "canvas" },
            message: "オブジェクトが重なっています",
            geometry: {
              frame: { number: 1, label: "canvas" },
              page: 1,
              kind: "text" as const,
              x: 1,
              y: 2,
              width: 3,
              height: 4,
            },
            overlappingGeometry: {
              frame: { number: 1, label: "canvas" },
              page: 1,
              kind: "image" as const,
              x: 2,
              y: 3,
              width: 4,
              height: 5,
            },
          },
        ],
      };
    });
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const checkCode = await run(["check", "--json", source.path, "--tectonic", "/opt/tectonic"], {
        compileDeckFrames: compiler,
      });
      expect(checkCode).toBe(EXIT_CODE.lintWarning);
      expect(compiler).toHaveBeenCalledTimes(1);
      expect(compiler).toHaveBeenCalledWith({
        inputPath: source.path,
        tectonicPath: "/opt/tectonic",
        includeImages: false,
      });
      const result = JSON.parse(String(stdout.mock.calls[0]?.[0]));
      expect(Object.keys(result)).toEqual(["file", "engine", "diagnostics", "summary"]);
      expect(Object.keys(result.engine)).toEqual(["name", "version"]);
      expect(Object.keys(result.summary)).toEqual(["errors", "warnings", "infos"]);
      expect(result).toMatchObject({
        file: source.path,
        engine: { name: "tectonic", version: "0.16.0" },
        summary: { errors: 0, warnings: 4, infos: 1 },
      });
      expect(
        result.diagnostics.map((diagnostic: { category: string; code: string }) => [
          diagnostic.category,
          diagnostic.code,
        ]),
      ).toEqual([
        ["lint", "L012"],
        ["compile", "overfull-hbox"],
        ["compile", "overfull-vbox"],
        ["layout", "canvas-overflow"],
        ["layout", "canvas-overlap"],
      ]);
      expect(
        result.diagnostics.map((diagnostic: Record<string, unknown>) => Object.keys(diagnostic)),
      ).toEqual([
        ["category", "code", "severity", "message", "frame", "location"],
        ["category", "code", "severity", "message", "frame", "sourceLines"],
        ["category", "code", "severity", "message", "frame"],
        ["category", "code", "severity", "message", "frame", "geometry"],
        ["category", "code", "severity", "message", "frame", "geometry", "overlappingGeometry"],
      ]);
      expect(result.diagnostics).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            category: "lint",
            code: "L012",
            frame: { number: 1, label: "canvas" },
          }),
          expect.objectContaining({
            category: "compile",
            code: "overfull-hbox",
            sourceLines: { start: 5, end: 6 },
          }),
          expect.objectContaining({ category: "compile", code: "overfull-vbox", frame: null }),
          expect.objectContaining({
            category: "layout",
            code: "canvas-overflow",
            geometry: expect.any(Object),
          }),
          expect.objectContaining({
            category: "layout",
            code: "canvas-overlap",
            overlappingGeometry: expect.any(Object),
          }),
        ]),
      );
      expect(stderr).not.toHaveBeenCalled();
      expect(await readFile(source.path, "utf8")).toBe(original);
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  });

  it("treats an info-only canvas overlap as success", async () => {
    const source = await fixture(
      "check-info.tex",
      deck(String.raw`\begin{frame}[label=canvas]{Canvas}Text\end{frame}`),
    );
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(
        await run(["check", source.path, "--json"], {
          compileDeckFrames: async () => ({
            engineVersion: "0.16.0",
            frames: [],
            warnings: [],
            layoutDiagnostics: [
              {
                kind: "canvas-overlap",
                severity: "info",
                frame: { number: 1, label: "canvas" },
                message: "オブジェクトが重なっています",
                geometry: {
                  frame: { number: 1, label: "canvas" },
                  page: 1,
                  kind: "text",
                  x: 1,
                  y: 2,
                  width: 3,
                  height: 4,
                },
              },
            ],
          }),
        }),
      ).toBe(EXIT_CODE.success);
      expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toMatchObject({
        summary: { errors: 0, warnings: 0, infos: 1 },
        diagnostics: [{ category: "layout", code: "canvas-overlap", severity: "info" }],
      });
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  });

  it("uses source positions in text output and maps every compiler E_* error to stderr exit 3", async () => {
    const source = await fixture("check-clean.tex", deck(""));
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const lintError = await fixture("check-error.tex", deck("¥section{bad}"));
      expect(
        await run(["check", lintError.path], {
          compileDeckFrames: async () => ({
            engineVersion: "0.16.0",
            frames: [],
            warnings: [],
            layoutDiagnostics: [],
          }),
        }),
      ).toBe(EXIT_CODE.lintWarning);
      expect(String(stdout.mock.calls[0]?.[0])).toMatch(/check-error\.tex:4:\d+: warning L021:/);
      stdout.mockClear();
      const lintFailure = await fixture(
        "check-lint-error.tex",
        deck(String.raw`\begin{frame}[label=canvas]{Canvas}
\begin{deckcanvas}
\begin{decktext}[x=0,y=0,w=1,size=huge]日本語\end{decktext}
\end{deckcanvas}
\end{frame}`),
      );
      expect(
        await run(["check", lintFailure.path], {
          compileDeckFrames: async () => ({
            engineVersion: "0.16.0",
            frames: [],
            warnings: [],
            layoutDiagnostics: [],
          }),
        }),
      ).toBe(EXIT_CODE.lintError);
      stdout.mockClear();
      expect(
        await run(["check", source.path], {
          compileDeckFrames: async () => ({
            engineVersion: "0.16.0",
            frames: [],
            warnings: [],
            layoutDiagnostics: [],
          }),
        }),
      ).toBe(EXIT_CODE.success);
      expect(String(stdout.mock.calls[0]?.[0])).toBe(`${source.path}: OK\n`);
      stdout.mockClear();
      for (const code of [
        "E_INPUT",
        "E_TECTONIC_NOT_FOUND",
        "E_TECTONIC_VERSION",
        "E_COMPILE",
        "E_RASTERIZE",
        "E_LIMIT",
        "E_IO",
        "E_CANCELLED",
      ]) {
        stderr.mockClear();
        const error = Object.assign(new Error(code), { code });
        expect(
          await run(["check", source.path, "--json"], {
            compileDeckFrames: async () => Promise.reject(error),
          }),
        ).toBe(EXIT_CODE.operationalFailure);
        expect(stdout).not.toHaveBeenCalled();
        expect(JSON.parse(String(stderr.mock.calls[0]?.[0]))).toEqual({
          error: { code, message: code },
        });
      }
      stderr.mockClear();
      expect(await run(["check", "missing.tex", "--json"])).toBe(EXIT_CODE.operationalFailure);
      expect(JSON.parse(String(stderr.mock.calls[0]?.[0])).error.code).toBe("E_IO");
      stderr.mockClear();
      expect(await run(["check", source.path, "--write", "--json"])).toBe(3);
      expect(JSON.parse(String(stderr.mock.calls.at(-1)?.[0]))).toEqual({
        error: { code: "E_USAGE", message: "check は --write をサポートしません" },
      });
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  });
});

describe("deck format", () => {
  const unformatted = deck(`\\begin{frame}[label=canvas]{Canvas}
\\begin{deckcanvas}
\\deckimage[w=.3,y=-0,x=.8]{image.png}
\\end{deckcanvas}
\\end{frame}`);

  it("writes only changed files and preserves no-write input", async () => {
    const source = await fixture("format.tex", unformatted);
    const expected = runCli("format", source.argvPath);
    expect(expected.status).toBe(0);
    expect(expected.stdout).toBe(
      "%% deck-source-version: 1\n\\documentclass[aspectratio=169]{beamer}\\input{deck-canvas-preamble}\\input{deck-style-preamble}\n\\begin{document}\n\\begin{frame}[label=canvas]{Canvas}\n\\begin{deckcanvas}\n\\deckimage[x=0.800,y=0.000,w=0.300]{image.png}\n\\end{deckcanvas}\n\\end{frame}\n\\end{document}\n",
    );
    expect(await readFile(source.path, "utf8")).toBe(unformatted);

    const written = runCli("format", "--write", source.argvPath);
    expect(written.stdout).toBe(`${source.argvPath}: formatted\n`);
    const firstMtime = (await stat(source.path)).mtimeMs;
    const unchanged = runCli("format", source.argvPath, "--write");
    expect(unchanged.stdout).toBe(`${source.argvPath}: unchanged\n`);
    expect((await stat(source.path)).mtimeMs).toBe(firstMtime);
  });

  it("uses the specified JSON shape for write and no-write", async () => {
    const source = await fixture("format-json.tex", unformatted);
    const noWrite = JSON.parse(runCli("format", "--json", source.argvPath).stdout);
    expect(Object.keys(noWrite)).toEqual(["file", "changed", "written", "formatted"]);
    expect(noWrite).toMatchObject({ file: source.argvPath, changed: true, written: false });
    const write = JSON.parse(runCli("format", source.argvPath, "--write", "--json").stdout);
    expect(write).toMatchObject({
      file: source.argvPath,
      changed: true,
      written: true,
      formatted: null,
    });
  });
});

describe("deck export", () => {
  it("parses PDF and HTML formats, output aliases, and usage failures", () => {
    expect(
      parseExportArgs(["talk.slide.tex", "--format", "pdf", "-o", "out.pdf", "--overwrite"]),
    ).toMatchObject({
      input: "talk.slide.tex",
      format: "pdf",
      output: "out.pdf",
      overwrite: true,
      error: undefined,
    });
    for (const argv of [
      ["talk.tex"],
      ["--format", "pdf"],
      ["talk.tex", "--format", "pdf", "--format", "pdf"],
      ["talk.tex", "--format", "pdf", "--output"],
      ["talk.tex", "--format", "pdf", "--unknown"],
    ]) {
      expect(parseExportArgs(argv).error).toBeDefined();
    }
    expect(parseExportArgs(["talk.tex", "--format", "html"])).toMatchObject({ error: undefined });
    expect(parseExportArgs(["talk.tex", "--format", "--json"])).toMatchObject({
      json: true,
      error: "オプションには値が必要です: --format",
    });
  });

  it("writes the documented human and JSON success shapes", async () => {
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const compiler = async () => ({
      format: "pdf" as const,
      inputPath: "/tmp/talk.slide.tex",
      outputPath: "/tmp/talk.pdf",
      overwritten: false,
      engineVersion: "0.16.0",
    });
    try {
      expect(
        await run(["export", "talk.slide.tex", "--format", "pdf"], { exportPdf: compiler }),
      ).toBe(0);
      expect(stdout).toHaveBeenLastCalledWith("talk.slide.tex -> talk.pdf\n");
      stdout.mockClear();
      expect(
        await run(["export", "talk.slide.tex", "--format", "pdf", "--json"], {
          exportPdf: compiler,
        }),
      ).toBe(0);
      expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toEqual({
        format: "pdf",
        input: "talk.slide.tex",
        output: "talk.pdf",
        overwritten: false,
        engine: { name: "tectonic", version: "0.16.0" },
      });
      expect(stderr).not.toHaveBeenCalled();
      stdout.mockClear();
      const html = vi.fn(async () => ({
        format: "html" as const,
        inputPath: "/tmp/talk.slide.tex",
        outputPath: "/tmp/talk-html",
        indexPath: "/tmp/talk-html/index.html",
        placeholders: [],
      }));
      expect(
        await run(["export", "talk.slide.tex", "--format", "html", "--json"], { exportHtml: html }),
      ).toBe(0);
      expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toMatchObject({
        format: "html",
        output: "/tmp/talk-html",
        index: "/tmp/talk-html/index.html",
      });
      expect(
        await run(["export", "talk.slide.tex", "--format", "html", "--overwrite"], {
          exportHtml: html,
        }),
      ).toBe(0);
      expect(html).toHaveBeenLastCalledWith({ inputPath: "talk.slide.tex", overwrite: true });
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  });

  it("announces the first Tectonic package download once on stderr, except with --json", async () => {
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const compiler = vi.fn(
      async (request: { onProgress?: (progress: PdfExportProgress) => void }) => {
        for (const [count, file] of ["latex.ltx", "beamer.cls", "pgf.sty"].entries())
          request.onProgress?.({ kind: "download", file, count: count + 1 });
        return {
          format: "pdf" as const,
          inputPath: "/tmp/talk.slide.tex",
          outputPath: "/tmp/talk.pdf",
          overwritten: false,
          engineVersion: "0.17.0",
        };
      },
    );
    try {
      expect(
        await run(["export", "talk.slide.tex", "--format", "pdf"], { exportPdf: compiler }),
      ).toBe(0);
      expect(stderr.mock.calls).toEqual([
        ["TeX パッケージを取得しています(初回のみ。数分かかることがあります)…\n"],
      ]);
      expect(stdout).toHaveBeenLastCalledWith("talk.slide.tex -> talk.pdf\n");
      stderr.mockClear();
      stdout.mockClear();
      expect(
        await run(["export", "talk.slide.tex", "--format", "pdf", "--json"], {
          exportPdf: compiler,
        }),
      ).toBe(0);
      expect(compiler.mock.calls.at(-1)?.[0].onProgress).toBeUndefined();
      expect(stderr).not.toHaveBeenCalled();
      expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toMatchObject({ format: "pdf" });
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  });

  it("keeps export failures on stderr with exit code 3", async () => {
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const compiler = async () => {
        const error = Object.assign(new Error("already exists"), { code: "E_OUTPUT_EXISTS" });
        throw error;
      };
      expect(
        await run(["export", "talk.tex", "--format", "pdf", "--json"], { exportPdf: compiler }),
      ).toBe(3);
      expect(stdout).not.toHaveBeenCalled();
      expect(JSON.parse(String(stderr.mock.calls[0]?.[0]))).toEqual({
        error: { code: "E_OUTPUT_EXISTS", message: "already exists" },
      });
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  });

  it("preserves E_IO rather than reporting an output preflight failure as internal", async () => {
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const compiler = async () => {
        throw Object.assign(new Error("output cannot be inspected"), { code: "E_IO" });
      };
      expect(
        await run(["export", "talk.tex", "--format", "pdf", "--json"], { exportPdf: compiler }),
      ).toBe(EXIT_CODE.operationalFailure);
      expect(stdout).not.toHaveBeenCalled();
      expect(JSON.parse(String(stderr.mock.calls[0]?.[0]))).toEqual({
        error: { code: "E_IO", message: "output cannot be inspected" },
      });
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  });

  it("warns with exit code 1 when HTML export replaces images with placeholders", async () => {
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const placeholders = [
        { path: "assets/chart.pdf", reason: "unsupported-format" as const, frames: [2, 3, 4, 7] },
        { path: "assets/missing.png", reason: "missing" as const, frames: [3] },
      ];
      const html = vi.fn(async () => ({
        format: "html" as const,
        inputPath: "/tmp/talk.slide.tex",
        outputPath: "/tmp/talk-html",
        indexPath: "/tmp/talk-html/index.html",
        placeholders,
      }));
      expect(
        await run(["export", "talk.slide.tex", "--format", "html"], { exportHtml: html }),
      ).toBe(1);
      expect(stdout).toHaveBeenCalledWith("talk.slide.tex -> /tmp/talk-html/index.html\n");
      const warning = String(stderr.mock.calls[0]?.[0]);
      expect(warning).toContain("frame 2-4, 7: assets/chart.pdf(PNG / JPEG 以外の形式)");
      expect(warning).toContain("frame 3: assets/missing.png(見つからない)");
      stdout.mockClear();
      stderr.mockClear();
      expect(
        await run(["export", "talk.slide.tex", "--format", "html", "--json"], { exportHtml: html }),
      ).toBe(1);
      expect(JSON.parse(String(stdout.mock.calls[0]?.[0]))).toMatchObject({ placeholders });
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  });

  it("preserves frame-rendering compiler errors as operational export failures", async () => {
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      for (const code of ["E_RASTERIZE", "E_LIMIT"] as const) {
        const compiler = async () => {
          throw Object.assign(new Error(`日本語の ${code} エラー`), { code });
        };
        expect(
          await run(["export", "talk.tex", "--format", "pdf", "--json"], { exportPdf: compiler }),
        ).toBe(EXIT_CODE.operationalFailure);
        expect(JSON.parse(String(stderr.mock.calls.at(-1)?.[0]))).toEqual({
          error: { code, message: `日本語の ${code} エラー` },
        });
      }
      expect(stdout).not.toHaveBeenCalled();
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  });
});

describe("E_COMPILE に lint error を添える", () => {
  // 管理プリアンブルに \deckbackground の定義が無いデッキ(L025)。TeX は Undefined control sequence で止まる。
  const outdated = `\\documentclass[aspectratio=169]{beamer}
%% deck-source-version: 1
%% style:begin
\\deckbackground{bg.png}
%% style:end
\\begin{document}
\\begin{frame}{A}
\\end{frame}
\\end{document}
`;
  // TeX が非 0 で終わった E_COMPILE(compiler の PdfExportError.texFailed)。
  const compileError = () =>
    new PdfExportError("E_COMPILE", "Undefined control sequence", undefined, { texFailed: true });

  it("コンパイルの間にファイルが変わっても、snapshot / export はコンパイル前の本文を lint する", async () => {
    const source = await fixture("talk.slide.tex", outdated);
    await writeFile(source.path.replace("talk.slide.tex", "bg.png"), "");
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    // コンパイル中の編集: 先頭に 2 行足し、\deckbackground を消す(今のファイルには L025 が無い)。
    const editThenFail = async () => {
      await writeFile(
        source.path,
        `% a\n% b\n${outdated.replace("\\deckbackground{bg.png}\n", "")}`,
      );
      throw compileError();
    };
    try {
      for (const [argv, dependencies] of [
        [
          ["snapshot", source.path, "-o", source.path.replace(/\.slide\.tex$/, "-snap"), "--json"],
          { compileDeckFrames: editThenFail },
        ],
        [["export", source.path, "--format", "pdf", "--json"], { exportPdf: editThenFail }],
      ] as const) {
        await writeFile(source.path, outdated);
        stderr.mockClear();
        expect(await run([...argv], dependencies)).toBe(EXIT_CODE.lintError);
        expect(JSON.parse(String(stderr.mock.calls[0]?.[0])).error.diagnostics).toMatchObject([
          { code: "L025", location: { line: 4, column: 1 } },
        ]);
      }
    } finally {
      stderr.mockRestore();
    }
  });

  it("TeX の失敗でない E_COMPILE(タイムアウト・起動失敗・log 欠落)には lint を添えず、終了コード 3 のまま", async () => {
    const source = await fixture("talk.slide.tex", outdated);
    await writeFile(source.path.replace("talk.slide.tex", "bg.png"), "");
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const out = source.path.replace(/\.slide\.tex$/, "-snap");
    try {
      for (const message of [
        "PDF のコンパイルが 300 秒でタイムアウトしました",
        "Tectonic の実行に失敗しました: Error: spawn EACCES",
        "Tectonic の最終 pass の log がありません",
      ]) {
        const reject = async () => Promise.reject(new PdfExportError("E_COMPILE", message));
        for (const [argv, dependencies] of [
          [["check", source.path, "--json"], { compileDeckFrames: reject }],
          [["snapshot", source.path, "-o", out, "--json"], { compileDeckFrames: reject }],
          [["export", source.path, "--format", "pdf", "--json"], { exportPdf: reject }],
        ] as const) {
          stderr.mockClear();
          expect(await run([...argv], dependencies)).toBe(EXIT_CODE.operationalFailure);
          expect(JSON.parse(String(stderr.mock.calls[0]?.[0]))).toEqual({
            error: { code: "E_COMPILE", message },
          });
        }
      }
    } finally {
      stderr.mockRestore();
    }
  });

  it("deck check: JSON は error.diagnostics に、テキストはメッセージの後に lint error を出す", async () => {
    const source = await fixture("talk.slide.tex", outdated);
    await writeFile(source.path.replace("talk.slide.tex", "bg.png"), "");
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const dependencies: CliDependencies = {
      compileDeckFrames: async () => Promise.reject(compileError()),
    };
    try {
      expect(await run(["check", source.path, "--json"], dependencies)).toBe(EXIT_CODE.lintError);
      const payload = JSON.parse(String(stderr.mock.calls[0]?.[0]));
      expect(payload.error).toMatchObject({
        code: "E_COMPILE",
        message: "Undefined control sequence",
        diagnostics: [{ code: "L025", severity: "error", location: { line: 4, column: 1 } }],
      });
      stderr.mockClear();
      expect(await run(["check", source.path], dependencies)).toBe(EXIT_CODE.lintError);
      const text = stderr.mock.calls.map((call) => String(call[0])).join("");
      expect(text).toMatch(/^Undefined control sequence\n/);
      expect(text).toContain(`${source.path}:4:1: error L025: `);
      expect(stdout).not.toHaveBeenCalled();
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  });

  it("deck snapshot も同じ(テキストと --json)。lint error が無ければ従来どおり", async () => {
    const source = await fixture("talk.slide.tex", outdated);
    await writeFile(source.path.replace("talk.slide.tex", "bg.png"), "");
    const clean = await fixture("clean.slide.tex", deck("\\begin{frame}{A}\n\\end{frame}"));
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const dependencies: CliDependencies = {
      compileDeckFrames: async () => Promise.reject(compileError()),
    };
    const out = (file: string) => file.replace(/\.slide\.tex$/, "-snap");
    try {
      expect(
        await run(["snapshot", source.path, "-o", out(source.path), "--json"], dependencies),
      ).toBe(EXIT_CODE.lintError);
      expect(JSON.parse(String(stderr.mock.calls[0]?.[0])).error).toMatchObject({
        code: "E_COMPILE",
        diagnostics: [{ code: "L025", location: { line: 4, column: 1 } }],
      });
      stderr.mockClear();
      expect(await run(["snapshot", source.path, "-o", out(source.path)], dependencies)).toBe(
        EXIT_CODE.lintError,
      );
      expect(stderr.mock.calls.map((call) => String(call[0])).join("")).toContain(
        `${source.path}:4:1: error L025: `,
      );
      expect(existsSync(out(source.path))).toBe(false);
      stderr.mockClear();
      expect(
        await run(["snapshot", clean.path, "-o", out(clean.path), "--json"], dependencies),
      ).toBe(EXIT_CODE.operationalFailure);
      expect(JSON.parse(String(stderr.mock.calls[0]?.[0]))).toEqual({
        error: { code: "E_COMPILE", message: "Undefined control sequence" },
      });
    } finally {
      stderr.mockRestore();
    }
  });

  it("deck snapshot の「ページが無い」(コンパイルは成功)には lint を添えず、終了コード 3 のまま", async () => {
    const source = await fixture("talk.slide.tex", outdated);
    await writeFile(source.path.replace("talk.slide.tex", "bg.png"), "");
    const output = source.path.replace(/\.slide\.tex$/, "-snap");
    const { code, stderr } = await snapshot(
      [source.path, "-o", output, "--json"],
      snapshotCompiled(snapshotFrame(1, null, [])),
    );
    expect(code).toBe(EXIT_CODE.operationalFailure);
    expect(JSON.parse(stderr)).toEqual({
      error: { code: "E_COMPILE", message: "snapshot 可能な PDF page がありません" },
    });
  });

  it("deck export --format pdf も同じ。lint error が無ければ従来どおり", async () => {
    const source = await fixture("talk.slide.tex", outdated);
    await writeFile(source.path.replace("talk.slide.tex", "bg.png"), "");
    const clean = await fixture("clean.slide.tex", deck("\\begin{frame}{A}\n\\end{frame}"));
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const dependencies: CliDependencies = { exportPdf: async () => Promise.reject(compileError()) };
    try {
      expect(await run(["export", source.path, "--format", "pdf", "--json"], dependencies)).toBe(
        EXIT_CODE.lintError,
      );
      expect(
        JSON.parse(String(stderr.mock.calls[0]?.[0])).error.diagnostics.map(
          (entry: { code: string }) => entry.code,
        ),
      ).toEqual(["L025"]);
      stderr.mockClear();
      expect(await run(["export", clean.path, "--format", "pdf", "--json"], dependencies)).toBe(
        EXIT_CODE.operationalFailure,
      );
      expect(JSON.parse(String(stderr.mock.calls[0]?.[0]))).toEqual({
        error: { code: "E_COMPILE", message: "Undefined control sequence" },
      });
    } finally {
      stderr.mockRestore();
    }
  });
});
