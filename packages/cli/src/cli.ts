/**
 * `deck` コマンドライン本体。outline / lint / format は core の解析・整形結果を、fonts は
 * スタイルトラック S2 のフォント解決結果をそのまま境界へ出す。
 *
 *   deck lint <file> [--json]             診断を stdout に出す
 *   deck format <file> [--write] [--json] 整形結果または書き込み結果を stdout に出す
 *   deck outline <file> [--json]          フレーム一覧を stdout に出す
 *
 * --json を含む成功結果は stdout、E_* エラーは stderr の JSON を維持する。人間向けの
 * 成功結果とエラーも、それぞれ stdout と stderr に出す。
 *
 * | 終了コード | 意味 |
 * | --- | --- |
 * | 0 | 成功または情報のみ |
 * | 1 | lint warning |
 * | 2 | lint error(check / snapshot / export の TeX のコンパイルエラー E_COMPILE に lint error が伴う場合を含む) |
 * | 3 | 操作失敗 (E_USAGE / E_IO / E_INTERNAL / 取得不能な font など) |
 */

import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  type CanvasGeometry,
  type CanvasLayoutDiagnostic,
  type CompileDeckFramesRequest,
  type CompileWarning,
  compileDeckFrames,
  type DeckFramesResult,
  exportPdf,
  frameSelectorFromAddress,
  PdfExportError,
  type PdfExportErrorCode,
  type PdfExportProgress,
  type PdfExportResult,
} from "@beamer-editor/compiler";
import {
  blankComments,
  formatDeck,
  frameLabel,
  framesOf,
  frameTitleText,
  type LintDiagnostic,
  lintSource,
  parseDeck,
  sourceLocation,
  texTokens,
} from "@beamer-editor/core";
import {
  editingPreviewOptions,
  exportHtml,
  type HtmlExportErrorCode,
  type HtmlExportResult,
  nodeTemplateFileSystem,
} from "@beamer-editor/html-export";
import {
  layoutSourceDiagnostics,
  previewDiagnosticMessage,
  renderEditingPreview,
  withEditableCanvasElements,
} from "@beamer-editor/renderer";
import { createNodeFileProbes } from "./file-probes.ts";
import {
  defaultFontPaths,
  type FetchResult,
  FONT_CATALOG,
  type FontResolution,
  fetchFont,
  nodeFontIO,
  resolveFont,
} from "./fonts.ts";
import { InitError, initDeck, updateManagedPreamble } from "./init.ts";
import { nodePdfRasterizer } from "./pdf-rasterizer.ts";
import type { inspectSavedPreview } from "./preview-layout.ts";
import { skillLintOptions } from "./skill.ts";

/** 既定で取得する標準フォント(theme-design.md §4)。 */
const DEFAULT_FAMILY = "Noto Sans CJK JP";

export const EXIT_CODE = {
  success: 0,
  lintWarning: 1,
  lintError: 2,
  operationalFailure: 3,
} as const;

type CliErrorCode = "E_USAGE" | "E_IO" | "E_INTERNAL" | PdfExportErrorCode | HtmlExportErrorCode;
const ERROR_EXIT_CODE: Record<CliErrorCode, number> = {
  E_USAGE: EXIT_CODE.operationalFailure,
  E_IO: EXIT_CODE.operationalFailure,
  E_INTERNAL: EXIT_CODE.operationalFailure,
  E_INPUT: EXIT_CODE.operationalFailure,
  E_OUTPUT_EXISTS: EXIT_CODE.operationalFailure,
  E_TECTONIC_NOT_FOUND: EXIT_CODE.operationalFailure,
  E_TECTONIC_VERSION: EXIT_CODE.operationalFailure,
  E_COMPILE: EXIT_CODE.operationalFailure,
  E_RASTERIZE: EXIT_CODE.operationalFailure,
  E_LIMIT: EXIT_CODE.operationalFailure,
  E_CANCELLED: EXIT_CODE.operationalFailure,
  E_ASSET: EXIT_CODE.operationalFailure,
};

/** E_* は payload の種類にかかわらず、呼び出し側の操作失敗として同じ終了コードにする。 */
export function exitCodeForError(code: CliErrorCode): number {
  return ERROR_EXIT_CODE[code];
}

export interface ParsedArgs {
  /** トップコマンド(例 "fonts")。省略時は undefined。 */
  command: string | undefined;
  /** サブコマンド(例 "status" / "fetch")。省略時は undefined。 */
  sub: string | undefined;
  /** 位置引数の family(fetch の対象)。省略時は undefined。 */
  family: string | undefined;
  /** --json フラグ。 */
  json: boolean;
  /** --write フラグ。 */
  write: boolean;
  /** init の同梱スキルだけを更新する。 */
  updateSkill: boolean;
  /** init でデッキのツール管理プリアンブルだけを更新する。 */
  updatePreamble: boolean;
  /** 未対応のオプション。 */
  unknownOptions: string[];
}

/**
 * argv(process.argv.slice(2) 相当)を解析する純関数。
 * --json / --write はどこに来ても拾う。フラグ以外の非フラグ語を command / sub / family
 * の順に割り当てる。family は空白を含みうるので、複数語の非フラグ引数は 3 つ目以降も
 * 連結して 1 つの family とする。
 */
export function parseArgs(argv: readonly string[]): ParsedArgs {
  const positional: string[] = [];
  const unknownOptions: string[] = [];
  let json = false;
  let write = false;
  let updateSkill = false;
  let updatePreamble = false;
  for (const arg of argv) {
    if (arg === "--json") json = true;
    else if (arg === "--write") write = true;
    else if (arg === "--update-skill") updateSkill = true;
    else if (arg === "--update-preamble") updatePreamble = true;
    else if (arg.startsWith("-")) unknownOptions.push(arg);
    else positional.push(arg);
  }
  const [command, sub, ...rest] = positional;
  return {
    command,
    sub,
    family: rest.length > 0 ? rest.join(" ") : undefined,
    json,
    write,
    updateSkill,
    updatePreamble,
    unknownOptions,
  };
}

/** status の 1 family 分を JSON 向けの素な形へ落とす。 */
function resolutionToJson(r: FontResolution) {
  return {
    family: r.family,
    status: r.status,
    license: r.license,
    files: r.files.map((f) => ({
      fileName: f.fileName,
      inUserDir: f.inUserDir,
      inCache: f.inCache,
    })),
  };
}

/** 状態の 1 行テキスト表現。 */
function statusLine(r: FontResolution): string {
  const detail =
    r.status === "unknown-family"
      ? "(名前参照のみ・各自インストール)"
      : `${r.files.length} ファイル / ${r.license ?? "-"}`;
  return `  [${r.status.padEnd(14)}] ${r.family}  ${detail}`;
}

async function runFontsStatus(json: boolean): Promise<number> {
  const paths = defaultFontPaths();
  const resolutions: FontResolution[] = [];
  for (const entry of FONT_CATALOG) {
    resolutions.push(await resolveFont(entry.family, paths, nodeFontIO));
  }
  if (json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          cacheDir: paths.cacheDir,
          userFontDir: paths.userFontDir,
          fonts: resolutions.map(resolutionToJson),
        },
        null,
        2,
      )}\n`,
    );
    return EXIT_CODE.success;
  }
  process.stdout.write(`フォント解決状態(cache: ${paths.cacheDir})\n`);
  if (resolutions.length === 0) {
    process.stdout.write("  (カタログが空です)\n");
  }
  for (const r of resolutions) {
    process.stdout.write(`${statusLine(r)}\n`);
  }
  return EXIT_CODE.success;
}

async function runFontsFetch(family: string, json: boolean): Promise<number> {
  const paths = defaultFontPaths();
  const before = await resolveFont(family, paths, nodeFontIO);
  if (before.status === "unknown-family") {
    // カタログ外は取得できない。名前参照のみとして案内し、非 0 で終える。
    if (json) {
      process.stdout.write(
        `${JSON.stringify({ family, status: "unknown-family", fetched: [], installed: [] }, null, 2)}\n`,
      );
    } else {
      process.stderr.write(
        `未知のフォント family: ${family}\n` +
          "  カタログに無いフォントは名前参照のみです。各自でインストールしてください。\n",
      );
    }
    return EXIT_CODE.operationalFailure;
  }
  const result: FetchResult = await fetchFont(family, paths, nodeFontIO);
  if (json) {
    process.stdout.write(`${JSON.stringify({ family, status: "ok", ...result }, null, 2)}\n`);
    return EXIT_CODE.success;
  }
  process.stdout.write(`フォント取得: ${family}\n`);
  process.stdout.write(
    `  取得 ${result.fetched.length} / スキップ ${result.skipped.length} / 配置 ${result.installed.length}\n`,
  );
  for (const f of result.fetched) process.stdout.write(`  取得: ${f}\n`);
  for (const f of result.skipped) process.stdout.write(`  スキップ(キャッシュ済み): ${f}\n`);
  for (const f of result.installed) process.stdout.write(`  配置: ${f}\n`);
  if (paths.userFontDir === null) {
    process.stdout.write("  (userFontDir 不明のため配置はスキップ・キャッシュのみ)\n");
  }
  return EXIT_CODE.success;
}

export const USAGE = `使い方: deck <command> ...

  deck init [directory] [--json]      新規または空のディレクトリへ新規デッキを生成
  deck init <directory> --update-skill [--json]  既存ディレクトリの .claude と .agents 配下の skills/beamer-deck/ を更新
  deck init <file> --update-preamble [--json]  デッキのツール管理プリアンブルを現行の内容に差し替える
  deck lint <file> [--json]           デッキを検査
  deck format <file> [--write] [--json]  デッキを正規化
  deck outline <file> [--json]        フレーム一覧を表示
  deck preview-check <file> [--frame <N|LABEL|label:LABEL>] [--layout] [--capture <directory>] [--json]  編集プレビューを検査
  deck verify <file> [--layout] [--tectonic <path>] [--report <file>] [--json]  検査結果を短く集約
  deck check <file> [--tectonic <path>] [--json]  実コンパイルで検査
  deck snapshot <file> -o <directory> [--frame <N|LABEL|label:LABEL>] [--tectonic <path>] [--json]
  deck export <file> --format pdf [-o <file>] [--overwrite] [--tectonic <path>] [--json]
  deck export <file> --format html [-o <directory>] [--overwrite] [--json]
  deck fonts status [--json]          フォントカタログ全 family の解決状態
  deck fonts fetch [family] [--json]  family(既定 "${DEFAULT_FAMILY}")を取得・配置
`;

/** E_* は成功出力と混ざらないよう常に stderr へ出す。 */
interface OutputSink {
  stdout: { write(value: string): unknown };
  stderr: { write(value: string): unknown };
}

function writeError(
  code: CliErrorCode,
  message: string,
  json: boolean,
  sink: OutputSink = process,
): void {
  if (json) {
    sink.stderr.write(`${JSON.stringify({ error: { code, message } }, null, 2)}\n`);
  } else {
    sink.stderr.write(`${message}\n`);
    if (code === "E_USAGE") sink.stderr.write(USAGE);
  }
}

/**
 * TeX のエラーで止まった E_COMPILE か(compiler の PdfExportError.texFailed)。lint error を添えるのは
 * この失敗だけで、起動の失敗・タイムアウト・パッケージ取得の失敗・log の欠落など環境やツール側の
 * E_COMPILE には添えない。
 */
function isTexFailure(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && "texFailed" in error && error.texFailed === true
  );
}

/**
 * TeX のコンパイルエラー(isTexFailure)に、同じデッキの lint error を添えて出す。古い管理
 * プリアンブル(L025)のように lint が原因を先に検出できる失敗を、TeX のエラーだけで終わらせない。
 * 終了コードを返す。lint error があれば失敗の原因はデッキ側にあるかもしれないので 2(lint error)に
 * し、エージェントが環境の失敗と取り違えないようにする。lint error が無ければ通常の E_COMPILE(3)。
 */
function reportCompileError(
  message: string,
  json: boolean,
  file: string,
  source: string,
  diagnostics: readonly LintDiagnostic[],
  sink: OutputSink = process,
): number {
  const errors = lintJson(
    file,
    source,
    diagnostics.filter((diagnostic) => diagnostic.severity === "error"),
  ).diagnostics;
  if (errors.length === 0) {
    writeError("E_COMPILE", message, json, sink);
    return exitCodeForError("E_COMPILE");
  }
  if (json) {
    sink.stderr.write(
      `${JSON.stringify({ error: { code: "E_COMPILE", message, diagnostics: errors } }, null, 2)}\n`,
    );
  } else {
    sink.stderr.write(`${message}\nlint のエラー(コンパイル失敗の原因かもしれません):\n`);
    for (const entry of errors)
      sink.stderr.write(
        `${file}:${entry.location.line}:${entry.location.column}: error ${entry.code}: ${entry.message}\n`,
      );
  }
  return EXIT_CODE.lintError;
}

/**
 * コンパイルの前に読んだ本文(コンパイル中にファイルが編集されても、失敗の報告ではこれを lint する)。
 * 読めなければ null(読めない入力はコンパイラが E_INPUT にする)。
 */
async function readSourceBeforeCompile(input: string): Promise<string | null> {
  return readFile(resolve(input), "utf8").catch(() => null);
}

/**
 * コンパイルに失敗したデッキの、コンパイル前に読んだ本文を deck check と同じオプションで lint する
 * (TeX のコンパイルエラーに添える用)。本文が無い・lint が例外を投げるときは null(元の E_COMPILE
 * だけを出す)。
 */
async function lintCompiledSource(
  input: string,
  source: string | null,
): Promise<{ source: string; diagnostics: LintDiagnostic[] } | null> {
  if (source === null) return null;
  try {
    const diagnostics = lintSource(source, {
      ...createNodeFileProbes(dirname(resolve(input))),
      ...(await skillLintOptions(input)),
    });
    return { source, diagnostics };
  } catch {
    return null;
  }
}

function lintJson(file: string, source: string, diagnostics: readonly LintDiagnostic[]) {
  let errors = 0;
  let warnings = 0;
  let infos = 0;
  const entries = diagnostics.map((diagnostic) => {
    if (diagnostic.severity === "error") errors++;
    else if (diagnostic.severity === "warning") warnings++;
    else infos++;
    const start = sourceLocation(source, diagnostic.span.start);
    const end = sourceLocation(source, diagnostic.span.end);
    return {
      code: diagnostic.code,
      severity: diagnostic.severity,
      message: diagnostic.message,
      location: {
        line: start.line,
        column: start.column,
        endLine: end.line,
        endColumn: end.column,
      },
    };
  });
  return { file, diagnostics: entries, summary: { errors, warnings, infos } };
}

async function runLint(file: string, json: boolean, sink: OutputSink = process): Promise<number> {
  let source: string;
  try {
    source = await readFile(resolve(file), "utf8");
  } catch (error) {
    writeError("E_IO", `読み込みに失敗しました: ${file}: ${errorMessage(error)}`, json, sink);
    return exitCodeForError("E_IO");
  }
  const probes = createNodeFileProbes(dirname(resolve(file)));
  const diagnostics = lintSource(source, { ...probes, ...(await skillLintOptions(file)) });
  const result = lintJson(file, source, diagnostics);
  if (json) sink.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else if (diagnostics.length === 0) sink.stdout.write(`${file}: OK\n`);
  else {
    for (const diagnostic of diagnostics) {
      const start = sourceLocation(source, diagnostic.span.start);
      sink.stdout.write(
        `${file}:${start.line}:${start.column}: ${diagnostic.severity} ${diagnostic.code}: ${diagnostic.message}\n`,
      );
    }
  }
  if (result.summary.errors > 0) return EXIT_CODE.lintError;
  if (result.summary.warnings > 0) return EXIT_CODE.lintWarning;
  return EXIT_CODE.success;
}

async function runOutline(file: string, json: boolean): Promise<number> {
  let source: string;
  try {
    source = await readFile(resolve(file), "utf8");
  } catch (error) {
    writeError("E_IO", `読み込みに失敗しました: ${file}: ${errorMessage(error)}`, json);
    return exitCodeForError("E_IO");
  }
  const frames = framesOf(parseDeck(source)).map((frame, index) => ({
    number: index + 1,
    label: frameLabel(frame),
    title: frameTitleText(frame, index + 1),
  }));
  if (json) process.stdout.write(`${JSON.stringify({ file, frames }, null, 2)}\n`);
  else {
    for (const frame of frames) {
      process.stdout.write(`${frame.number}. [${frame.label ?? "-"}] ${frame.title}\n`);
    }
  }
  return EXIT_CODE.success;
}

export interface ParsedPreviewCheckArgs {
  input: string | undefined;
  frame: string | undefined;
  layout: boolean;
  capture: string | undefined;
  json: boolean;
  error: string | undefined;
}

/** capture は layout が検査を完了した後の HTML プレビュー PNG を新規 directory に保存する。 */
export function parsePreviewCheckArgs(argv: readonly string[]): ParsedPreviewCheckArgs {
  let input: string | undefined;
  let frame: string | undefined;
  let layout = false;
  let capture: string | undefined;
  let json = false;
  let error: string | undefined;
  const seen = new Set<string>();
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--frame") {
      if (seen.has(arg)) error ??= "オプションを重複して指定できません: --frame";
      seen.add(arg);
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("-"))
        error ??= "オプションには値が必要です: --frame";
      else {
        frame = value;
        index++;
      }
    } else if (arg === "--capture") {
      if (seen.has(arg)) error ??= "オプションを重複して指定できません: --capture";
      seen.add(arg);
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("-"))
        error ??= "オプションには値が必要です: --capture";
      else {
        capture = value;
        index++;
      }
    } else if (arg === "--json" || arg === "--layout") {
      if (seen.has(arg)) error ??= `オプションを重複して指定できません: ${arg}`;
      seen.add(arg);
      if (arg === "--json") json = true;
      else layout = true;
    } else if (arg?.startsWith("-")) error ??= `不明なオプション: ${arg}`;
    else if (input === undefined) input = arg;
    else error ??= "preview-check には入力ファイルを 1 つ指定してください";
  }
  if (!error && input === undefined) error = "preview-check には入力ファイルを指定してください";
  if (!error && capture !== undefined && !layout)
    error = "--capture には --layout を指定してください";
  return { input, frame, layout, capture, json, error };
}

interface PreviewCheckDiagnostic {
  category: "preview" | "image";
  code: string;
  severity: "error" | "info" | "warning";
  message: string;
  frame: CheckFrame | null;
  location: { line: number; column: number; endLine: number; endColumn: number };
  reference?: string;
  affectedFrames?: readonly number[];
}

function previewCheckSummary(diagnostics: readonly PreviewCheckDiagnostic[]) {
  let errors = 0;
  let infos = 0;
  let warnings = 0;
  for (const diagnostic of diagnostics) {
    if (diagnostic.severity === "error") errors++;
    else if (diagnostic.severity === "warning") warnings++;
    else infos++;
  }
  return { errors, warnings, infos };
}

function previewCheckLocation(source: string, start: number, end: number) {
  const from = sourceLocation(source, start);
  const to = sourceLocation(source, end);
  return { line: from.line, column: from.column, endLine: to.line, endColumn: to.column };
}

type PreviewCheckStatus = {
  name: string;
  status: "completed" | "unavailable";
  scope?: "html-without-fragments";
  message?: string;
};

async function runPreviewCheck(
  parsed: ParsedPreviewCheckArgs,
  dependencies: CliDependencies,
  sink: OutputSink = process,
): Promise<number> {
  if (parsed.error) return usageError(parsed.error, parsed.json, sink);
  const input = parsed.input as string;
  let source: string;
  try {
    source = await readFile(resolve(input), "utf8");
  } catch (error) {
    writeError(
      "E_IO",
      `読み込みに失敗しました: ${input}: ${errorMessage(error)}`,
      parsed.json,
      sink,
    );
    return exitCodeForError("E_IO");
  }

  const files = nodeTemplateFileSystem(dirname(resolve(input)));
  const preview = renderEditingPreview(source, (doc) => editingPreviewOptions(doc, files));
  const frames = preview.deck.frames.map((frame) => ({
    number: frame.index,
    label: frame.label,
    title: frame.titleText,
  }));
  let selected: Set<number> | undefined;
  if (parsed.frame !== undefined) {
    const selector = frameSelectorFromAddress(parsed.frame);
    const matches = frames.filter((frame) =>
      selector.kind === "number" ? frame.number === selector.value : frame.label === selector.value,
    );
    if (matches.length !== 1) {
      writeError(
        "E_INPUT",
        `指定された frame selector が不正です: ${selector.value}`,
        parsed.json,
        sink,
      );
      return exitCodeForError("E_INPUT");
    }
    selected = new Set(matches.map((frame) => frame.number));
  }
  const includeFrame = (diagnostic: (typeof preview.diagnostics)[number]) =>
    selected === undefined || (diagnostic.frame !== null && selected.has(diagnostic.frame.number));
  const sourceDiagnostics = preview.diagnostics.filter((diagnostic) => {
    if (selected === undefined || diagnostic.frame !== null) return includeFrame(diagnostic);
    return (
      diagnostic.affectedFrames === undefined ||
      diagnostic.affectedFrames.some((number) => selected.has(number))
    );
  });
  const selectedFrames = frames.filter(
    (frame) => selected === undefined || selected.has(frame.number),
  );
  if (parsed.capture !== undefined && selectedFrames.length === 0) {
    writeError("E_INPUT", "撮影できる frame がありません", parsed.json, sink);
    return exitCodeForError("E_INPUT");
  }
  let checks: string[] | PreviewCheckStatus[] = ["renderer", "image-references"];
  let layoutUnavailable: string | undefined;
  let captureResult: import("./chromium-pipe.ts").CaptureResult | undefined;
  if (parsed.layout) {
    const { BROWSER_CHECKS, inspectSavedPreview } = await import("./preview-layout.ts");
    const deck = withEditableCanvasElements(
      {
        ...preview.deck,
        frames: preview.deck.frames.filter(
          (frame) => selected === undefined || selected.has(frame.index),
        ),
      },
      preview.expansionMap,
    );
    const capture = parsed.capture === undefined ? undefined : resolve(parsed.capture);
    if (capture !== undefined && (await pathExists(capture))) {
      writeError("E_OUTPUT_EXISTS", `出力先は既に存在します: ${capture}`, parsed.json, sink);
      return exitCodeForError("E_OUTPUT_EXISTS");
    }
    const layout = await (dependencies.inspectSavedPreview ?? inspectSavedPreview)(
      input,
      deck,
      capture,
    );
    checks = [
      { name: "renderer", status: "completed" },
      { name: "image-references", status: "completed" },
      ...BROWSER_CHECKS.map<PreviewCheckStatus>((name) => ({
        name,
        status: layout.status,
        scope: "html-without-fragments",
        ...(layout.status === "unavailable" ? { message: layout.message } : {}),
      })),
    ];
    sourceDiagnostics.push(
      ...layoutSourceDiagnostics(deck, preview.expansionMap, layout.findings ?? []),
    );
    if (layout.status === "unavailable") layoutUnavailable = layout.message;
    if (parsed.capture !== undefined) {
      captureResult =
        layout.status === "unavailable"
          ? { status: "unavailable", files: [], message: layout.message }
          : (layout.capture ?? {
              status: "unavailable",
              files: [],
              message: "撮影結果を取得できませんでした。",
            });
    }
  }
  const diagnostics: PreviewCheckDiagnostic[] = sourceDiagnostics.map((diagnostic) => {
    return {
      category: diagnostic.category,
      code: diagnostic.code,
      severity: diagnostic.severity,
      message: diagnostic.message,
      frame: diagnostic.frame,
      location: previewCheckLocation(source, diagnostic.span.start, diagnostic.span.end),
      ...(diagnostic.reference ? { reference: diagnostic.reference } : {}),
      ...(diagnostic.affectedFrames ? { affectedFrames: diagnostic.affectedFrames } : {}),
    };
  });
  const summary = previewCheckSummary(diagnostics);
  if (parsed.json) {
    sink.stdout.write(
      `${JSON.stringify({ file: input, checks, frames: selectedFrames, diagnostics, summary, ...(captureResult === undefined ? {} : { capture: { output: parsed.capture, scope: "html-without-fragments", overlay: 1, ...captureResult } }) }, null, 2)}\n`,
    );
  } else {
    if (parsed.layout)
      sink.stdout.write(
        `${input}: ブラウザー検査の対象は部分コンパイル画像を差し込む前の HTML です。\n`,
      );
    if (layoutUnavailable !== undefined)
      sink.stdout.write(`${input}: ブラウザー検査を完了できませんでした。 ${layoutUnavailable}\n`);
    else if (diagnostics.length === 0)
      sink.stdout.write(`${input}: 編集プレビューは問題ありません\n`);
    for (const diagnostic of diagnostics) {
      sink.stdout.write(
        `${input}:${diagnostic.location.line}:${diagnostic.location.column}: ${diagnostic.severity} ${diagnostic.code}: ${previewDiagnosticMessage(diagnostic)}${checkFrame(diagnostic.frame)}\n`,
      );
    }
    if (captureResult?.status === "unavailable") {
      sink.stdout.write(`${input}: 画像を保存できませんでした。 ${captureResult.message}\n`);
    } else if (captureResult) {
      for (const item of captureResult.files)
        sink.stdout.write(
          `${input}: frame ${item.frame} -> ${join(parsed.capture as string, item.file)}\n`,
        );
    }
  }
  if (layoutUnavailable !== undefined || captureResult?.status === "unavailable")
    return EXIT_CODE.operationalFailure;
  if (summary.errors > 0) return EXIT_CODE.lintError;
  return summary.warnings > 0 ? EXIT_CODE.lintWarning : EXIT_CODE.success;
}

export interface ParsedCheckArgs {
  input: string | undefined;
  tectonic: string | undefined;
  json: boolean;
  write: boolean;
  error: string | undefined;
}

interface ParsedVerifyArgs {
  input: string | undefined;
  layout: boolean;
  tectonic: string | undefined;
  report: string | undefined;
  json: boolean;
  error: string | undefined;
}

function parseVerifyArgs(argv: readonly string[]): ParsedVerifyArgs {
  let input: string | undefined;
  let layout = false;
  let tectonic: string | undefined;
  let report: string | undefined;
  let json = false;
  let error: string | undefined;
  const seen = new Set<string>();
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--json" || arg === "--layout") {
      if (seen.has(arg)) error ??= `オプションを重複して指定できません: ${arg}`;
      seen.add(arg);
      if (arg === "--json") json = true;
      else layout = true;
    } else if (arg === "--tectonic" || arg === "--report") {
      if (seen.has(arg)) error ??= `オプションを重複して指定できません: ${arg}`;
      seen.add(arg);
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("-"))
        error ??= `オプションには値が必要です: ${arg}`;
      else {
        if (arg === "--tectonic") tectonic = value;
        else report = value;
        index++;
      }
    } else if (arg?.startsWith("-")) error ??= `不明なオプション: ${arg}`;
    else if (input === undefined) input = arg;
    else error ??= "verify には入力ファイルを 1 つ指定してください";
  }
  if (!error && input === undefined) error = "verify には入力ファイルを指定してください";
  return { input, layout, tectonic, report, json, error };
}

type CapturedCommand = { exitCode: number; stdout: string; stderr: string };

async function captureCommand(
  action: (sink: OutputSink) => Promise<number>,
): Promise<CapturedCommand> {
  let stdout = "";
  let stderr = "";
  const sink: OutputSink = {
    stdout: {
      write: (value) => {
        stdout += value;
      },
    },
    stderr: {
      write: (value) => {
        stderr += value;
      },
    },
  };
  return { exitCode: await action(sink), stdout, stderr };
}

function jsonOutput(output: string): unknown {
  try {
    return output === "" ? undefined : JSON.parse(output);
  } catch {
    return undefined;
  }
}

function compactDiagnostics(result: unknown, check: string) {
  if (typeof result !== "object" || result === null || !("diagnostics" in result)) return [];
  const diagnostics = result.diagnostics;
  if (!Array.isArray(diagnostics)) return [];
  return diagnostics.map((diagnostic) => {
    const item = diagnostic as Record<string, unknown>;
    const frame = item.frame as { number?: unknown; label?: unknown } | null | undefined;
    const location = item.location as { line?: unknown; column?: unknown } | undefined;
    const sourceLines = item.sourceLines as { start?: number; end?: number } | undefined;
    return {
      check,
      severity: item.severity,
      code: item.code,
      ...(frame === null || frame === undefined
        ? {}
        : { frame: { number: frame.number, label: frame.label } }),
      ...(location === undefined
        ? {}
        : { location: { line: location.line, column: location.column } }),
      ...(sourceLines === undefined ? {} : { sourceLines }),
      ...(Array.isArray(item.affectedFrames) ? { affectedFrames: item.affectedFrames } : {}),
    };
  });
}

function commandError(result: unknown) {
  if (typeof result !== "object" || result === null || !("error" in result)) return undefined;
  return result.error as { code: string; message?: string; diagnostics?: unknown };
}

function compactErrorStatus(result: unknown) {
  const error = commandError(result);
  return error && { code: error.code, message: compactMessage(error.message) };
}

function compactMessage(value: unknown) {
  return typeof value === "string" ? value.replaceAll(/\s+/g, " ").slice(0, 240) : undefined;
}

type InputRevision = {
  files: Map<string, FileRevision | null>;
};

type FileRevision = {
  contents: Buffer;
  device: bigint;
  inode: bigint;
  size: bigint;
  modified: bigint;
  changed: bigint;
};

async function fileRevision(path: string): Promise<FileRevision> {
  const before = await stat(path, { bigint: true });
  if (!before.isFile()) {
    const error = new Error(`通常ファイルではありません: ${path}`) as NodeJS.ErrnoException;
    error.code = "E_NONREGULAR";
    throw error;
  }
  const contents = await readFile(path);
  const after = await stat(path, { bigint: true });
  if (
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    before.size !== after.size ||
    before.mtimeNs !== after.mtimeNs ||
    before.ctimeNs !== after.ctimeNs
  )
    throw new Error("入力ファイルの読み取り中に変更されました。");
  return {
    contents,
    device: after.dev,
    inode: after.ino,
    size: after.size,
    modified: after.mtimeNs,
    changed: after.ctimeNs,
  };
}

type TeXReference =
  | { kind: "package"; name: string }
  | { kind: "theme"; name: string; variant: string }
  | { kind: "input"; name: string };

function unbracedInputName(source: string, from: number): string | undefined {
  let cursor = from;
  while (cursor < source.length) {
    const character = source[cursor];
    if (character === "%") {
      while (cursor < source.length && source[cursor] !== "\n") cursor++;
      if (source[cursor] === "\n") cursor++;
    } else if (character !== undefined && /\s/.test(character)) cursor++;
    else break;
  }
  if (source[cursor] === "{") return undefined;
  let name = "";
  let quoted = false;
  while (cursor < source.length) {
    const character = source[cursor];
    if (character === "%") {
      while (cursor < source.length && source[cursor] !== "\n") cursor++;
      if (source[cursor] === "\n") cursor++;
      continue;
    }
    if (character === '"') {
      quoted = !quoted;
      cursor++;
      continue;
    }
    if (character === undefined || (!quoted && /\s/.test(character))) break;
    if (!quoted && character === "\\") return name || undefined;
    if (!quoted && "{}".includes(character)) return undefined;
    if (quoted && (character === "\n" || character === "\r")) return undefined;
    name += character;
    cursor++;
  }
  return quoted ? undefined : name || undefined;
}

/** Literal local references only: TeX runtime and macro-generated dependencies are intentionally excluded. */
function texReferences(contents: Buffer): TeXReference[] {
  const original = contents.toString("utf8");
  const source = blankComments(original);
  const executableStarts = new Set(
    [...texTokens(original)]
      .filter(
        (token) =>
          token.kind === "command" &&
          [
            "usepackage",
            "RequirePackage",
            "usetheme",
            "usecolortheme",
            "usefonttheme",
            "useinnertheme",
            "useoutertheme",
            "input",
            "include",
          ].includes(token.name),
      )
      .map((token) => token.start),
  );
  const references: TeXReference[] = [];
  for (const match of source.matchAll(
    /\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{([^{}]*)\}/g,
  )) {
    if (!executableStarts.has(match.index)) continue;
    for (const name of (match[1] ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item && !/[\\#]/.test(item)))
      references.push({ kind: "package", name });
  }
  for (const match of source.matchAll(
    /\\use(?:(color|font|inner|outer))?theme\s*(?:\[[^\]]*\])?\s*\{([^{}]*)\}/g,
  )) {
    if (!executableStarts.has(match.index)) continue;
    for (const name of (match[2] ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item && !/[\\#]/.test(item)))
      references.push({ kind: "theme", name, variant: match[1] ?? "" });
  }
  for (const match of source.matchAll(/\\(?:input|include)\s*\{([^{}]*)\}/g)) {
    if (!executableStarts.has(match.index)) continue;
    const name = (match[1] ?? "").trim();
    if (name && !/[\\#]/.test(name)) references.push({ kind: "input", name });
  }
  for (const token of texTokens(original)) {
    if (token.kind !== "command" || token.name !== "input") continue;
    const name = unbracedInputName(original, token.end);
    if (name && !/[\\#]/.test(name)) references.push({ kind: "input", name });
  }
  return references;
}

function localReferenceCandidates(
  reference: TeXReference,
  containing: string,
  root: string,
  templateDirectories: readonly string[],
): string[] {
  const name =
    reference.kind === "theme"
      ? `beamer${reference.variant}theme${reference.name}${reference.name.endsWith(".sty") ? "" : ".sty"}`
      : reference.kind === "package"
        ? `${reference.name}${reference.name.endsWith(".sty") ? "" : ".sty"}`
        : reference.name;
  // Tectonic tries the .tex fallback even when the literal name already contains a suffix.
  const names = reference.kind === "input" ? [name, `${name}.tex`] : [name];
  return [
    ...new Set([
      ...names.flatMap((item) => [resolve(dirname(containing), item), resolve(root, item)]),
      ...(reference.kind === "theme"
        ? templateDirectories.map((directory) => resolve(root, "templates", directory, name))
        : []),
    ]),
  ];
}

async function inputRevision(input: string): Promise<InputRevision> {
  const source = resolve(input);
  const root = resolve(dirname(source));
  const templateDirectories = nodeTemplateFileSystem(root).templateDirs();
  const files = new Map<string, FileRevision | null>();
  const pending = [source];
  while (pending.length > 0) {
    const path = pending.pop();
    if (path === undefined || files.has(path)) continue;
    try {
      const revision = await fileRevision(path);
      files.set(path, revision);
      for (const reference of texReferences(revision.contents)) {
        for (const candidate of localReferenceCandidates(
          reference,
          path,
          root,
          templateDirectories,
        )) {
          if (!files.has(candidate)) pending.push(candidate);
        }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (path === source || !["ENOENT", "ENOTDIR", "E_NONREGULAR"].includes(code ?? ""))
        throw error;
      // Keep literal missing candidates too: creating one while verify runs invalidates the result.
      files.set(path, null);
    }
  }
  return { files };
}

function fileRevisionsEqual(left: FileRevision | null, right: FileRevision | null) {
  if (left === null || right === null) return left === right;
  return (
    Buffer.compare(left.contents, right.contents) === 0 &&
    left.device === right.device &&
    left.inode === right.inode &&
    left.size === right.size &&
    left.modified === right.modified &&
    left.changed === right.changed
  );
}

async function inputIsUnchanged(input: string, original: InputRevision): Promise<boolean> {
  try {
    const current = await inputRevision(input);
    return (
      current.files.size === original.files.size &&
      [...original.files].every(
        ([path, revision]) =>
          current.files.has(path) && fileRevisionsEqual(revision, current.files.get(path) ?? null),
      )
    );
  } catch {
    return false;
  }
}

interface VerificationReportFile {
  writeFile(contents: string): Promise<void>;
  close(): Promise<void>;
}

interface VerificationReportIO {
  canonicalDirectory(path: string): Promise<string>;
  makeTemporaryDirectory(prefix: string): Promise<string>;
  openFile(path: string, flags: "wx"): Promise<VerificationReportFile>;
  linkFile(existingPath: string, newPath: string): Promise<void>;
  removeDirectory(path: string): Promise<void>;
}

const nodeVerificationReportIO: VerificationReportIO = {
  canonicalDirectory: realpath,
  makeTemporaryDirectory: mkdtemp,
  openFile: (path, flags) => open(path, flags),
  linkFile: link,
  removeDirectory: (path) => rm(path, { recursive: true, force: true }),
};

/** Stage under the canonical parent, then atomically publish without replacing an existing report. */
export async function writeVerificationReport(
  output: string,
  contents: string | ((publishedOutput: string) => string),
  io: VerificationReportIO = nodeVerificationReportIO,
  afterWrite?: () => Promise<void>,
): Promise<string> {
  const parent = await io.canonicalDirectory(dirname(output));
  const finalPath = join(parent, basename(output));
  let stagingDirectory: string | undefined;
  let file: VerificationReportFile | undefined;
  try {
    stagingDirectory = await io.makeTemporaryDirectory(join(parent, ".deck-verify-"));
    file = await io.openFile(join(stagingDirectory, "report.json"), "wx");
    await file.writeFile(typeof contents === "string" ? contents : contents(finalPath));
    await file.close();
    file = undefined;
    await afterWrite?.();
    await io.linkFile(join(stagingDirectory, "report.json"), finalPath);
    return finalPath;
  } catch (error) {
    if (file !== undefined) {
      await file.close().catch(() => undefined);
    }
    throw error;
  } finally {
    if (stagingDirectory !== undefined)
      await io.removeDirectory(stagingDirectory).catch(() => undefined);
  }
}

/** Run the existing checks without widening their machine-inspection scope. */
async function runVerify(parsed: ParsedVerifyArgs, dependencies: CliDependencies): Promise<number> {
  if (parsed.error) return usageError(parsed.error, parsed.json);
  const input = parsed.input as string;
  const output = parsed.report === undefined ? undefined : resolve(parsed.report);
  if (output !== undefined && (await pathExists(output))) {
    writeError("E_OUTPUT_EXISTS", `出力先は既に存在します: ${parsed.report}`, parsed.json);
    return exitCodeForError("E_OUTPUT_EXISTS");
  }
  let original: InputRevision;
  try {
    original = await inputRevision(input);
  } catch (error) {
    writeError("E_IO", `入力を固定できません: ${input}: ${errorMessage(error)}`, parsed.json);
    return exitCodeForError("E_IO");
  }
  const changed = async () => {
    if (await inputIsUnchanged(input, original)) return false;
    writeError(
      "E_IO",
      `検証中に入力が変更されました。保存後に再実行してください: ${input}`,
      parsed.json,
    );
    return true;
  };
  const lint = await captureCommand((sink) => runLint(input, true, sink));
  if (await changed()) return EXIT_CODE.operationalFailure;
  const check = await captureCommand((sink) =>
    runCheck(
      { input, tectonic: parsed.tectonic, json: true, write: false, error: undefined },
      dependencies,
      sink,
    ),
  );
  if (await changed()) return EXIT_CODE.operationalFailure;
  const preview = await captureCommand((sink) =>
    runPreviewCheck(
      {
        input,
        frame: undefined,
        layout: parsed.layout,
        capture: undefined,
        json: true,
        error: undefined,
      },
      dependencies,
      sink,
    ),
  );
  if (await changed()) return EXIT_CODE.operationalFailure;
  const parseOutput = ({ exitCode, stdout, stderr }: CapturedCommand) => ({
    exitCode,
    stdout: jsonOutput(stdout),
    stderr: jsonOutput(stderr),
  });
  const parsedOutputs = {
    lint: parseOutput(lint),
    check: parseOutput(check),
    preview: parseOutput(preview),
  };
  const diagnostics = Object.entries(parsedOutputs).flatMap(([name, value]) => [
    ...compactDiagnostics(value.stdout, name),
    ...compactDiagnostics(commandError(value.stderr), name),
  ]);
  const previewJson = parsedOutputs.preview.stdout as
    | { checks: (string | PreviewCheckStatus)[] }
    | undefined;
  const previewChecks =
    previewJson?.checks.map((item) =>
      typeof item === "string"
        ? { name: item, status: "completed" as const }
        : { ...item, message: compactMessage(item.message) },
    ) ?? [];
  const unavailable = previewChecks.find((item) => item.status === "unavailable");
  const browserStatus = !parsed.layout
    ? "not-requested"
    : unavailable || !previewJson
      ? "unavailable"
      : "completed";
  const checks = Object.entries(parsedOutputs).map(([name, value]) => ({
    name,
    status:
      value.stdout === undefined || (name === "preview" && unavailable !== undefined)
        ? "unavailable"
        : "completed",
    exitCode: value.exitCode,
    error: compactErrorStatus(value.stderr),
  }));
  const exitCode = Math.max(lint.exitCode, check.exitCode, preview.exitCode);
  const result = {
    file: input,
    exitCode,
    checks,
    previewChecks,
    browserStatus,
    diagnostics,
    visual: { status: "unreviewed", browserRequested: parsed.layout },
    ...(parsed.report === undefined
      ? {}
      : { report: { output: parsed.report, status: "completed" as const } }),
  };
  let successfulReport = result.report;
  const writeSummary = (finalExitCode: number, report: unknown = result.report) => {
    if (parsed.json) {
      process.stdout.write(
        `${JSON.stringify({ ...result, exitCode: finalExitCode, ...(report === undefined ? {} : { report }) })}\n`,
      );
      return;
    }
    for (const check of checks) {
      const error = check.error ? ` ${check.error.code} ${check.error.message ?? ""}` : "";
      process.stdout.write(`${check.name}: ${check.status} (${check.exitCode})${error}\n`);
    }
    const reason = unavailable && "message" in unavailable ? unavailable.message : undefined;
    process.stdout.write(`browser: ${browserStatus}${reason ? ` ${reason}` : ""}\n`);
    for (const diagnostic of diagnostics) {
      const frame =
        diagnostic.frame === undefined
          ? ""
          : ` frame ${diagnostic.frame.number}${diagnostic.frame.label == null ? "" : ` (${diagnostic.frame.label})`}`;
      const location = diagnostic.location
        ? ` ${diagnostic.location.line}:${diagnostic.location.column}`
        : diagnostic.sourceLines
          ? ` ${diagnostic.sourceLines.start}${diagnostic.sourceLines.end === diagnostic.sourceLines.start ? "" : `-${diagnostic.sourceLines.end}`}`
          : "";
      process.stdout.write(
        `${diagnostic.check} ${diagnostic.severity} ${diagnostic.code}${frame}${location}\n`,
      );
    }
    process.stdout.write("visual: unreviewed\n");
    if (report !== undefined) {
      const state = report as { output?: unknown; status?: unknown };
      process.stdout.write(`report: ${String(state.status)} ${String(state.output)}\n`);
    }
    process.stdout.write(`${input}: verify exit ${finalExitCode}\n`);
  };
  if (output !== undefined) {
    try {
      const afterWrite = async () => {
        if (await inputIsUnchanged(input, original)) return;
        throw Object.assign(
          new Error("検証中に入力が変更されました。保存後に再実行してください。"),
          {
            code: "E_INPUT_CHANGED",
          },
        );
      };
      const reportContents = (publishedOutput: string) =>
        `${JSON.stringify(
          {
            ...result,
            report: { output: publishedOutput, status: "completed" },
            details: parsedOutputs,
          },
          null,
          2,
        )}\n`;
      const publishedOutput = dependencies.writeVerificationReport
        ? await dependencies.writeVerificationReport(output, reportContents, afterWrite)
        : await writeVerificationReport(output, reportContents, undefined, afterWrite);
      successfulReport = { output: publishedOutput, status: "completed" as const };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code === "EEXIST" ? "E_OUTPUT_EXISTS" : "E_IO";
      const message =
        code === "E_OUTPUT_EXISTS"
          ? `出力先は既に存在します: ${parsed.report}`
          : `レポートを保存できません: ${parsed.report}: ${errorMessage(error)}`;
      const inputChanged = (error as NodeJS.ErrnoException).code === "E_INPUT_CHANGED";
      if (inputChanged) {
        writeError(
          "E_IO",
          "検証中に入力が変更されました。保存後に再実行してください。",
          parsed.json,
        );
        return EXIT_CODE.operationalFailure;
      }
      writeSummary(EXIT_CODE.operationalFailure, {
        output: parsed.report,
        status: "unavailable",
        reason: compactMessage(message),
      });
      writeError(code, message, parsed.json);
      return EXIT_CODE.operationalFailure;
    }
  }
  writeSummary(exitCode, successfulReport);
  return exitCode;
}

/** check は値を伴う --tectonic を持つので汎用パーサとは分離する。 */
export function parseCheckArgs(argv: readonly string[]): ParsedCheckArgs {
  let input: string | undefined;
  let tectonic: string | undefined;
  let json = false;
  let write = false;
  let error: string | undefined;
  const seen = new Set<string>();
  const takeValue = (name: string, value: string | undefined): string | undefined => {
    if (seen.has(name)) {
      error ??= `オプションを重複して指定できません: ${name}`;
      return undefined;
    }
    seen.add(name);
    if (value === undefined || value.startsWith("-")) {
      error ??= `オプションには値が必要です: ${name}`;
      return undefined;
    }
    return value;
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === undefined) break;
    if (arg === "--tectonic") {
      const value = takeValue("--tectonic", argv[index + 1]);
      if (value !== undefined) {
        tectonic = value;
        index++;
      }
    } else if (arg === "--json" || arg === "--write") {
      if (seen.has(arg)) error ??= `オプションを重複して指定できません: ${arg}`;
      seen.add(arg);
      if (arg === "--json") json = true;
      else write = true;
    } else if (arg.startsWith("-")) {
      error ??= `不明なオプション: ${arg}`;
    } else if (input === undefined) {
      input = arg;
    } else {
      error ??= "check には入力ファイルを 1 つ指定してください";
    }
  }
  if (!error && input === undefined) error = "check には入力ファイルを指定してください";
  return { input, tectonic, json, write, error };
}

type CheckSeverity = "error" | "warning" | "info";

interface CheckFrame {
  number: number;
  label: string | null;
}

interface CheckDiagnostic {
  category: "lint" | "compile" | "layout";
  code: string;
  severity: CheckSeverity;
  message: string;
  frame: CheckFrame | null;
  location?: { line: number; column: number; endLine: number; endColumn: number };
  sourceLines?: { start: number; end: number };
  geometry?: CanvasGeometry;
  overlappingGeometry?: CanvasGeometry;
}

function checkFrame(frame: CheckFrame | null): string {
  return frame === null
    ? ""
    : ` [frame ${frame.number}${frame.label === null ? "" : ` (${frame.label})`}]`;
}

function frameForLint(diagnostic: LintDiagnostic, result: DeckFramesResult): CheckFrame | null {
  return (
    result.frames.find(
      (frame) =>
        diagnostic.span.start >= frame.span.start && diagnostic.span.start < frame.span.end,
    )?.address ?? null
  );
}

function lintCheckDiagnostics(
  source: string,
  diagnostics: readonly LintDiagnostic[],
  result: DeckFramesResult,
): CheckDiagnostic[] {
  return diagnostics.map((diagnostic) => {
    const start = sourceLocation(source, diagnostic.span.start);
    const end = sourceLocation(source, diagnostic.span.end);
    return {
      category: "lint",
      code: diagnostic.code,
      severity: diagnostic.severity,
      message: diagnostic.message,
      frame: frameForLint(diagnostic, result),
      location: {
        line: start.line,
        column: start.column,
        endLine: end.line,
        endColumn: end.column,
      },
    };
  });
}

function compileCheckDiagnostics(warnings: readonly CompileWarning[]): CheckDiagnostic[] {
  return warnings.map((warning) => ({
    category: "compile",
    code: warning.kind,
    severity: "warning",
    message: warning.message,
    frame: warning.frame,
    ...(warning.sourceLines === null ? {} : { sourceLines: warning.sourceLines }),
  }));
}

function layoutCheckDiagnostics(diagnostics: readonly CanvasLayoutDiagnostic[]): CheckDiagnostic[] {
  return diagnostics.map((diagnostic) => ({
    category: "layout",
    code: diagnostic.kind,
    severity: diagnostic.severity,
    message: diagnostic.message,
    frame: diagnostic.frame,
    geometry: diagnostic.geometry,
    ...(diagnostic.overlappingGeometry === undefined
      ? {}
      : { overlappingGeometry: diagnostic.overlappingGeometry }),
  }));
}

function checkSummary(diagnostics: readonly CheckDiagnostic[]) {
  let errors = 0;
  let warnings = 0;
  let infos = 0;
  for (const diagnostic of diagnostics) {
    if (diagnostic.severity === "error") errors++;
    else if (diagnostic.severity === "warning") warnings++;
    else infos++;
  }
  return { errors, warnings, infos };
}

function writeCheckText(
  file: string,
  diagnostics: readonly CheckDiagnostic[],
  sink: OutputSink = process,
): void {
  if (diagnostics.length === 0) {
    sink.stdout.write(`${file}: OK\n`);
    return;
  }
  for (const diagnostic of diagnostics) {
    const position = diagnostic.location
      ? `${file}:${diagnostic.location.line}:${diagnostic.location.column}`
      : diagnostic.sourceLines
        ? `${file}:${diagnostic.sourceLines.start}${
            diagnostic.sourceLines.end === diagnostic.sourceLines.start
              ? ""
              : `-${diagnostic.sourceLines.end}`
          }`
        : file;
    sink.stdout.write(
      `${position}: ${diagnostic.severity} ${diagnostic.code}: ${diagnostic.message}${checkFrame(diagnostic.frame)}\n`,
    );
  }
}

async function runCheck(
  parsed: ParsedCheckArgs,
  dependencies: CliDependencies,
  sink: OutputSink = process,
): Promise<number> {
  if (parsed.error) return usageError(parsed.error, parsed.json, sink);
  if (parsed.write) return usageError("check は --write をサポートしません", parsed.json, sink);
  const input = parsed.input as string;
  let source: string;
  try {
    source = await readFile(resolve(input), "utf8");
  } catch (error) {
    writeError(
      "E_IO",
      `読み込みに失敗しました: ${input}: ${errorMessage(error)}`,
      parsed.json,
      sink,
    );
    return exitCodeForError("E_IO");
  }
  const lintDiagnostics = lintSource(source, {
    ...createNodeFileProbes(dirname(resolve(input))),
    ...(await skillLintOptions(input)),
  });
  let compiled: DeckFramesResult;
  try {
    compiled = await (dependencies.compileDeckFrames ?? compileDeckFrames)({
      inputPath: input,
      ...(parsed.tectonic === undefined ? {} : { tectonicPath: parsed.tectonic }),
      includeImages: false,
    });
  } catch (error) {
    const possibleCode =
      error !== null &&
      typeof error === "object" &&
      "code" in error &&
      typeof error.code === "string"
        ? error.code
        : undefined;
    const code: CliErrorCode =
      possibleCode !== undefined && possibleCode in ERROR_EXIT_CODE
        ? (possibleCode as CliErrorCode)
        : "E_INTERNAL";
    if (code === "E_COMPILE" && isTexFailure(error))
      return reportCompileError(
        errorMessage(error),
        parsed.json,
        input,
        source,
        lintDiagnostics,
        sink,
      );
    writeError(code, errorMessage(error), parsed.json, sink);
    return exitCodeForError(code);
  }
  const diagnostics = [
    ...lintCheckDiagnostics(source, lintDiagnostics, compiled),
    ...compileCheckDiagnostics(compiled.warnings),
    ...layoutCheckDiagnostics(compiled.layoutDiagnostics),
  ];
  const summary = checkSummary(diagnostics);
  if (parsed.json) {
    sink.stdout.write(
      `${JSON.stringify(
        {
          file: input,
          engine: { name: "tectonic", version: compiled.engineVersion },
          diagnostics,
          summary,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    writeCheckText(input, diagnostics, sink);
  }
  if (summary.errors > 0) return EXIT_CODE.lintError;
  if (summary.warnings > 0) return EXIT_CODE.lintWarning;
  return EXIT_CODE.success;
}

async function runFormat(file: string, write: boolean, json: boolean): Promise<number> {
  let source: string;
  try {
    source = await readFile(resolve(file), "utf8");
  } catch (error) {
    writeError("E_IO", `読み込みに失敗しました: ${file}: ${errorMessage(error)}`, json);
    return exitCodeForError("E_IO");
  }
  let formatted: string;
  try {
    formatted = formatDeck(source);
  } catch (error) {
    writeError("E_INTERNAL", `整形に失敗しました: ${errorMessage(error)}`, json);
    return exitCodeForError("E_INTERNAL");
  }
  const changed = formatted !== source;
  if (write && changed) {
    try {
      await writeFile(resolve(file), formatted, "utf8");
    } catch (error) {
      writeError("E_IO", `書き込みに失敗しました: ${file}: ${errorMessage(error)}`, json);
      return exitCodeForError("E_IO");
    }
  }
  if (json) {
    process.stdout.write(
      `${JSON.stringify({ file, changed, written: write && changed, formatted: write ? null : formatted }, null, 2)}\n`,
    );
  } else if (write) {
    process.stdout.write(`${file}: ${changed ? "formatted" : "unchanged"}\n`);
  } else {
    process.stdout.write(formatted);
  }
  return EXIT_CODE.success;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface ParsedExportArgs {
  input: string | undefined;
  format: string | undefined;
  output: string | undefined;
  overwrite: boolean;
  tectonic: string | undefined;
  json: boolean;
  error: string | undefined;
}

/** export は短縮 -o と値を伴うオプションを持つため、既存の汎用パーサとは分離する。 */
export function parseExportArgs(argv: readonly string[]): ParsedExportArgs {
  let input: string | undefined;
  let format: string | undefined;
  let output: string | undefined;
  let tectonic: string | undefined;
  let overwrite = false;
  let json = false;
  let error: string | undefined;
  const seen = new Set<string>();
  const takeValue = (name: string, value: string | undefined): string | undefined => {
    if (seen.has(name)) {
      error ??= `オプションを重複して指定できません: ${name}`;
      return undefined;
    }
    seen.add(name);
    if (value === undefined || value.startsWith("-")) {
      error ??= `オプションには値が必要です: ${name}`;
      return undefined;
    }
    return value;
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === undefined) break;
    if (arg === "--format") {
      const value = takeValue("--format", argv[index + 1]);
      if (value !== undefined) {
        format = value;
        index++;
      }
    } else if (arg === "-o" || arg === "--output") {
      const value = takeValue("--output", argv[index + 1]);
      if (value !== undefined) {
        output = value;
        index++;
      }
    } else if (arg === "--tectonic") {
      const value = takeValue("--tectonic", argv[index + 1]);
      if (value !== undefined) {
        tectonic = value;
        index++;
      }
    } else if (arg === "--overwrite" || arg === "--json") {
      const name = arg;
      if (seen.has(name)) error ??= `オプションを重複して指定できません: ${name}`;
      seen.add(name);
      if (arg === "--overwrite") overwrite = true;
      else json = true;
    } else if (arg.startsWith("-")) {
      error ??= `不明なオプション: ${arg}`;
    } else if (input === undefined) {
      input = arg;
    } else {
      error ??= "export には入力ファイルを 1 つ指定してください";
    }
  }
  if (!error && input === undefined) error = "export には入力ファイルを指定してください";
  if (!error && format === undefined)
    error = "export には --format pdf または html を指定してください";
  if (!error && format !== "pdf" && format !== "html") error = `未対応の出力形式: ${format}`;
  return { input, format, output, overwrite, tectonic, json, error };
}

export interface CliDependencies {
  inspectSavedPreview?: typeof inspectSavedPreview;
  compileDeckFrames?: (request: CompileDeckFramesRequest) => Promise<DeckFramesResult>;
  exportPdf?: (request: {
    inputPath: string;
    outputPath?: string;
    overwrite?: boolean;
    tectonicPath?: string;
    onProgress?: (progress: PdfExportProgress) => void;
  }) => Promise<PdfExportResult>;
  exportHtml?: (request: {
    inputPath: string;
    outputPath?: string;
    overwrite?: boolean;
  }) => Promise<HtmlExportResult>;
  /** Test seams for snapshot publication and cleanup failures. */
  writeSnapshotFile?: (
    path: string,
    data: Uint8Array | string,
    options: { flag: "wx" },
  ) => Promise<void>;
  cleanupSnapshotDirectory?: (path: string) => Promise<void>;
  /** Test seam for the final report publication boundary. */
  writeVerificationReport?: (
    output: string,
    contents: (publishedOutput: string) => string,
    afterWrite?: () => Promise<void>,
  ) => Promise<string>;
}

export interface ParsedSnapshotArgs {
  input: string | undefined;
  output: string | undefined;
  frame: string | undefined;
  tectonic: string | undefined;
  json: boolean;
  error: string | undefined;
}

export function parseSnapshotArgs(argv: readonly string[]): ParsedSnapshotArgs {
  let input: string | undefined,
    output: string | undefined,
    frame: string | undefined,
    tectonic: string | undefined;
  let json = false,
    error: string | undefined;
  const seen = new Set<string>();
  const value = (name: string, next: string | undefined) => {
    if (seen.has(name)) {
      error ??= `オプションを重複して指定できません: ${name}`;
      return undefined;
    }
    seen.add(name);
    if (!next || next.startsWith("-")) {
      error ??= `オプションには値が必要です: ${name}`;
      return undefined;
    }
    return next;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-o" || arg === "--output" || arg === "--frame" || arg === "--tectonic") {
      const name = arg === "-o" ? "--output" : arg;
      const v = value(name, argv[i + 1]);
      if (v !== undefined) {
        if (name === "--output") output = v;
        else if (name === "--frame") frame = v;
        else tectonic = v;
        i++;
      }
    } else if (arg === "--json") {
      if (seen.has(arg)) error ??= "オプションを重複して指定できません: --json";
      seen.add(arg);
      json = true;
    } else if (arg?.startsWith("-")) error ??= `不明なオプション: ${arg}`;
    else if (!input) input = arg;
    else error ??= "snapshot には入力ファイルを 1 つ指定してください";
  }
  if (!error && !input) error = "snapshot には入力ファイルを指定してください";
  if (!error && !output) error = "snapshot には --output を指定してください";
  return { input, output, frame, tectonic, json, error };
}

/** A snapshot directory is published only after this marker has been created. */
const COMPLETE_MARKER = ".deck-snapshot-complete";

function snapshotFileName(frame: number, page: number): string {
  return `frame-${String(frame).padStart(6, "0")}-page-${String(page).padStart(6, "0")}.png`;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

async function runSnapshot(
  parsed: ParsedSnapshotArgs,
  dependencies: CliDependencies,
): Promise<number> {
  if (parsed.error) return usageError(parsed.error, parsed.json);
  const input = parsed.input as string,
    displayOutput = parsed.output as string,
    output = resolve(displayOutput);
  // An early, readable rejection. mkdir below stays the authority on existence.
  if (await pathExists(output)) {
    writeError("E_OUTPUT_EXISTS", `出力先は既に存在します: ${output}`, parsed.json);
    return 3;
  }
  let filesystemOutput: string;
  try {
    const parent = await realpath(dirname(output));
    const parentInfo = await stat(parent);
    if (!parentInfo.isDirectory()) throw new Error("出力先の親はディレクトリである必要があります");
    filesystemOutput = join(parent, basename(output));
  } catch (error) {
    writeError("E_IO", `出力先を作成できません: ${errorMessage(error)}`, parsed.json);
    return 3;
  }
  const compiledSource = await readSourceBeforeCompile(input);
  // Only a successful mkdir makes this process the owner of `filesystemOutput`, and only an owner
  // may remove it on failure. Its parent is canonicalized above so a retargeted symlink cannot
  // redirect writes or cleanup after the reservation.
  let reserved = false;
  let published = false;
  try {
    const writeSnapshotFile = dependencies.writeSnapshotFile ?? writeFile;
    const compiler =
      dependencies.compileDeckFrames ??
      ((request: CompileDeckFramesRequest) =>
        compileDeckFrames(request, { rasterizer: nodePdfRasterizer }));
    const compiled = await compiler({
      inputPath: input,
      ...(parsed.tectonic ? { tectonicPath: parsed.tectonic } : {}),
      includeImages: true,
      ...(parsed.frame === undefined
        ? {}
        : {
            frameSelectors: [frameSelectorFromAddress(parsed.frame)],
          }),
    });
    // selector 指定時は compiler が選択外 frame の images を空にして返す。
    // 全 frame の snapshot では、空の frame も結果 JSON に残す。
    const frames =
      parsed.frame === undefined
        ? compiled.frames
        : compiled.frames.filter((frame) => frame.images.length > 0);
    const outputs = frames.flatMap((item) =>
      item.images.map((image) => ({
        frame: item.address.number,
        label: item.address.label,
        image,
        file: snapshotFileName(item.address.number, image.page),
      })),
    );
    // コンパイル自体は成功しているので TeX の失敗ではない。texFailed を渡さない PdfExportError は
    // texFailed が false になり、lint は添えない。
    if (!outputs.length)
      throw new PdfExportError("E_COMPILE", "snapshot 可能な PDF page がありません");
    // mkdir is atomic and never replaces an existing directory, so it doubles as the publication
    // reservation: a concurrent creator wins and we leave their entry untouched.
    try {
      await mkdir(filesystemOutput);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        throw Object.assign(new Error(`出力先は既に存在します: ${output}`), {
          code: "E_OUTPUT_EXISTS",
        });
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
        code: "E_IO",
      });
    }
    reserved = true;
    try {
      for (const item of outputs)
        await writeSnapshotFile(join(filesystemOutput, item.file), item.image.png, { flag: "wx" });
      // マーカーがないディレクトリは未完成として扱う。全 PNG の保存後に公開する。
      await writeSnapshotFile(join(filesystemOutput, COMPLETE_MARKER), "", { flag: "wx" });
    } catch (error) {
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
        code: "E_IO",
      });
    }
    published = true;
    if (parsed.json)
      process.stdout.write(
        `${JSON.stringify(
          {
            file: input,
            output: displayOutput,
            frames: frames.map((item) => ({
              number: item.address.number,
              label: item.address.label,
              images: item.images.map((image) => ({
                page: image.page,
                file: snapshotFileName(item.address.number, image.page),
                width: image.width,
                height: image.height,
                bytes: image.png.byteLength,
              })),
            })),
            engine: { name: "tectonic", version: compiled.engineVersion },
          },
          null,
          2,
        )}\n`,
      );
    else
      for (const item of outputs)
        process.stdout.write(
          `${input}: frame ${item.frame}${item.label === null ? "" : ` (${item.label})`} page ${item.image.page} -> ${join(displayOutput, item.file)}\n`,
        );
    return 0;
  } catch (error) {
    if (reserved && !published)
      try {
        await (
          dependencies.cleanupSnapshotDirectory ??
          ((path: string) => rm(path, { recursive: true, force: true }))
        )(filesystemOutput);
      } catch {
        // cleanup 失敗時は marker なしの未完成 directory が残り得る。
      }
    const candidate: unknown =
      error && typeof error === "object" && "code" in error && typeof error.code === "string"
        ? error.code
        : undefined;
    const code: CliErrorCode =
      typeof candidate === "string" && Object.hasOwn(ERROR_EXIT_CODE, candidate)
        ? (candidate as CliErrorCode)
        : "E_INTERNAL";
    const linted =
      code === "E_COMPILE" && isTexFailure(error)
        ? await lintCompiledSource(input, compiledSource)
        : null;
    if (linted !== null)
      return reportCompileError(
        errorMessage(error),
        parsed.json,
        input,
        linted.source,
        linted.diagnostics,
      );
    writeError(code, errorMessage(error), parsed.json);
    return exitCodeForError(code);
  }
}

/** 連続するフレーム番号をまとめる。ロゴや背景は全フレームに出るので、列挙すると長くなる。 */
function frameRanges(frames: readonly number[]): string {
  const ranges: string[] = [];
  for (let i = 0; i < frames.length; ) {
    let j = i;
    while (j + 1 < frames.length && frames[j + 1] === (frames[j] as number) + 1) j++;
    ranges.push(j > i ? `${frames[i]}-${frames[j]}` : `${frames[i]}`);
    i = j + 1;
  }
  return ranges.join(", ");
}

function defaultPdfOutputForDisplay(input: string): string {
  if (input.endsWith(".slide.tex")) return `${input.slice(0, -".slide.tex".length)}.pdf`;
  const extension = extname(input);
  return `${extension.length > 0 ? input.slice(0, -extension.length) : input}.pdf`;
}

async function runExport(parsed: ParsedExportArgs, dependencies: CliDependencies): Promise<number> {
  if (parsed.error) return usageError(parsed.error, parsed.json);
  // parseExportArgs has validated these conditions above.
  const input = parsed.input as string;
  // 失敗の報告で lint する、コンパイル前の本文(PDF のときだけ読む)。
  let compiledSource: string | null = null;
  try {
    if (parsed.format === "html") {
      if (parsed.tectonic !== undefined)
        return usageError("HTML export は --tectonic をサポートしません", parsed.json);
      const result = await (dependencies.exportHtml ?? exportHtml)({
        inputPath: input,
        ...(parsed.output === undefined ? {} : { outputPath: parsed.output }),
        ...(parsed.overwrite ? { overwrite: true } : {}),
      });
      const placeholders = result.placeholders;
      if (parsed.json) {
        process.stdout.write(
          `${JSON.stringify({ format: "html", input, output: result.outputPath, index: result.indexPath, placeholders }, null, 2)}\n`,
        );
      } else {
        process.stdout.write(`${input} -> ${result.indexPath}\n`);
        // 書き出しは成功するが図が欠けるので、気づけるよう stderr に残す。
        if (placeholders.length > 0)
          process.stderr.write(
            `警告: 次の画像は HTML に出せず、プレースホルダーにしたか省きました(HTML が複製するのはデッキ配下の PNG / JPEG だけです)\n${placeholders
              .map(
                (p) =>
                  `  frame ${frameRanges(p.frames)}: ${p.path || "(画像パス未指定)"}(${p.reason === "unsupported-format" ? "PNG / JPEG 以外の形式" : "見つからない"})\n`,
              )
              .join("")}`,
          );
      }
      return placeholders.length > 0 ? EXIT_CODE.lintWarning : EXIT_CODE.success;
    }
    compiledSource = await readSourceBeforeCompile(input);
    // A cold Tectonic cache downloads hundreds of files before compiling. Say
    // so once, on stderr, so the wait is explained; --json keeps output machine-only.
    let announcedDownload = false;
    const result = await (dependencies.exportPdf ?? exportPdf)({
      inputPath: input,
      ...(parsed.output === undefined ? {} : { outputPath: parsed.output }),
      ...(parsed.overwrite ? { overwrite: true } : {}),
      ...(parsed.tectonic === undefined ? {} : { tectonicPath: parsed.tectonic }),
      ...(parsed.json
        ? {}
        : {
            onProgress: () => {
              if (announcedDownload) return;
              announcedDownload = true;
              process.stderr.write(
                "TeX パッケージを取得しています(初回のみ。数分かかることがあります)…\n",
              );
            },
          }),
    });
    if (parsed.json) {
      process.stdout.write(
        `${JSON.stringify(
          {
            format: result.format,
            input,
            output: parsed.output ?? defaultPdfOutputForDisplay(input),
            overwritten: result.overwritten,
            engine: { name: "tectonic", version: result.engineVersion },
          },
          null,
          2,
        )}\n`,
      );
    } else {
      process.stdout.write(`${input} -> ${parsed.output ?? defaultPdfOutputForDisplay(input)}\n`);
    }
    return EXIT_CODE.success;
  } catch (error) {
    const possibleCode =
      error !== null &&
      typeof error === "object" &&
      "code" in error &&
      typeof error.code === "string"
        ? error.code
        : undefined;
    const code: CliErrorCode =
      possibleCode !== undefined && possibleCode in ERROR_EXIT_CODE
        ? (possibleCode as CliErrorCode)
        : "E_INTERNAL";
    // lint は失敗したときだけ走らせる(成功時の書き出しを遅くしない)。
    const linted =
      code === "E_COMPILE" && isTexFailure(error)
        ? await lintCompiledSource(input, compiledSource)
        : null;
    if (linted !== null)
      return reportCompileError(
        errorMessage(error),
        parsed.json,
        input,
        linted.source,
        linted.diagnostics,
      );
    writeError(code, errorMessage(error), parsed.json);
    return exitCodeForError(code);
  }
}

function usageError(message: string, json: boolean, sink: OutputSink = process): number {
  writeError("E_USAGE", message, json, sink);
  return exitCodeForError("E_USAGE");
}

/** サブコマンドのディスパッチ。終了コードを返す(副作用は stdout/stderr のみ)。 */
export async function run(
  argv: readonly string[],
  dependencies: CliDependencies = {},
): Promise<number> {
  if (argv[0] === "export") return runExport(parseExportArgs(argv.slice(1)), dependencies);
  if (argv[0] === "check") return runCheck(parseCheckArgs(argv.slice(1)), dependencies);
  if (argv[0] === "snapshot") return runSnapshot(parseSnapshotArgs(argv.slice(1)), dependencies);
  if (argv[0] === "preview-check")
    return runPreviewCheck(parsePreviewCheckArgs(argv.slice(1)), dependencies);
  if (argv[0] === "verify") return runVerify(parseVerifyArgs(argv.slice(1)), dependencies);
  const { command, sub, family, json, write, updateSkill, updatePreamble, unknownOptions } =
    parseArgs(argv);
  if (unknownOptions.length > 0) return usageError(`不明なオプション: ${unknownOptions[0]}`, json);
  if (updateSkill && command !== "init")
    return usageError("--update-skill は init でだけ使用できます", json);
  if (updatePreamble && command !== "init")
    return usageError("--update-preamble は init でだけ使用できます", json);
  if (command === "init" && updatePreamble) {
    if (updateSkill)
      return usageError("--update-skill と --update-preamble は併用できません", json);
    if (write || sub === undefined || family !== undefined)
      return usageError("init --update-preamble にはデッキのファイルを1つ指定してください", json);
    try {
      const result = await updateManagedPreamble(sub);
      process.stdout.write(
        json
          ? `${JSON.stringify(result, null, 2)}\n`
          : `${result.file}: ${result.changed ? "ツール管理プリアンブルを更新しました" : "ツール管理プリアンブルは最新です"}\n`,
      );
      return EXIT_CODE.success;
    } catch (error) {
      const code = error instanceof InitError ? error.code : "E_INTERNAL";
      writeError(code, errorMessage(error), json);
      return exitCodeForError(code);
    }
  }
  if (command === "init") {
    if (write || family !== undefined || (updateSkill && sub === undefined))
      return usageError("init にはディレクトリを1つまで指定してください（--write 非対応）", json);
    try {
      const result = await initDeck(sub ?? ".", { updateSkill });
      process.stdout.write(
        json
          ? `${JSON.stringify(result, null, 2)}\n`
          : `${result.directory}: ${updateSkill ? "同梱スキルを更新しました" : "新規デッキを生成しました"}\n${result.files.join("\n")}\n`,
      );
      return EXIT_CODE.success;
    } catch (error) {
      const code = error instanceof InitError ? error.code : "E_INTERNAL";
      writeError(code, errorMessage(error), json);
      return exitCodeForError(code);
    }
  }
  if (command === "lint") {
    if (write) return usageError("lint は --write をサポートしません", json);
    if (sub === undefined || family !== undefined)
      return usageError("lint にはファイルを 1 つ指定してください", json);
    return runLint(sub, json);
  }
  if (command === "format") {
    if (sub === undefined || family !== undefined)
      return usageError("format にはファイルを 1 つ指定してください", json);
    return runFormat(sub, write, json);
  }
  if (command === "outline") {
    if (write) return usageError("outline は --write をサポートしません", json);
    if (sub === undefined || family !== undefined)
      return usageError("outline にはファイルを 1 つ指定してください", json);
    return runOutline(sub, json);
  }
  if (command === "fonts") {
    if (write) return usageError("fonts は --write をサポートしません", json);
    if (sub === "status") return runFontsStatus(json);
    if (sub === "fetch") return runFontsFetch(family ?? DEFAULT_FAMILY, json);
    return usageError(`不明なサブコマンド: fonts ${sub ?? ""}`, json);
  }
  if (command === undefined && argv.length === 0) {
    process.stderr.write(USAGE);
    return EXIT_CODE.success;
  }
  if (command === undefined) return usageError("コマンドを指定してください", json);
  return usageError(`不明なコマンド: ${command}`, json);
}

// エントリポイント(import されたときは実行しない)。Windows のパス形式でも一致するよう
// pathToFileURL で比較する(Node 標準イディオム)。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      const json = process.argv.slice(2).includes("--json");
      writeError("E_INTERNAL", `内部エラー: ${errorMessage(error)}`, json);
      process.exitCode = exitCodeForError("E_INTERNAL");
    });
}
