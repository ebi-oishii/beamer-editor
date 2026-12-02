import type { CanvasFontSize } from "@beamer-editor/core";
/**
 * AST → HTML プレビュー(Phase 4)。
 *
 * - スライドは論理サイズ固定(455.24pt × 256.07pt = 160mm × 90mm)。
 *   ホスト側が CSS transform でスケールする(design.md §4.4)。
 * - 数式は KaTeX(同期描画)。描画失敗は KaTeX のエラー表示に任せる(throwOnError: false)。
 * - オーバーレイは data-min / data-max 属性で表現し、ビューアがステップに応じて表示を切り替える。
 * - 生ブロックはプレースホルダ表示(部分コンパイル画像は Phase 6)。
 * - キャンバスの本文領域と文字サイズ実寸は Theme(theme.ts)から取る。
 *   幾何はテーマパックの実測 metrics と一致させる(docs/theme-design.md)。
 */

import type {
  BlockNode,
  CanvasNode,
  DeckDocument,
  ExpansionMap,
  FrameNode,
  InlineNode,
  LengthSpec,
  LintOptions,
  ListItemNode,
  ParagraphNode,
  PreviewBlockKind,
  PreviewBlockStyle,
  PreviewLogo,
  PreviewStyle,
  RawFrameNode,
  SourceSpan,
} from "@beamer-editor/core";
import {
  blankComments,
  type DetachStatus,
  detachStatusesOf,
  expandDeck,
  figureLikeRawInline,
  fragmentPreambleOf,
  framesOf,
  frameTitleText,
  mapExpandedRangeToSourceExact,
  mapExpandedToSource,
  missingTemplateImageMessage,
  previewImageDiagnostics,
  rawFragmentKey,
  styleImageOverrides,
} from "@beamer-editor/core";
import katex from "katex";
import { MONO_FONT_FALLBACK } from "./font-stack.js";
import type { LayoutCode } from "./layout-findings.js";
import { DEFAULT_THEME, type Theme } from "./theme.js";

export interface RenderedFrame {
  index: number;
  label: string | null;
  titleText: string;
  html: string;
  /** 元ソース上の frame 環境の範囲。プレビューからソース位置へ移動するために使う。 */
  sourceSpan: SourceSpan;
  /** オーバーレイの総ステップ数(1 なら段階表示なし)。 */
  stepCount: number;
  isRaw: boolean;
  allowFrameBreaks?: boolean;
  /** deckcanvas 直下の画像・テキスト・図。ID はこの描画 version の frame 内だけで有効。 */
  canvasElements?: RenderedCanvasElement[];
}

export interface RenderedCanvasElement {
  id: string;
  kind: "image" | "text" | "figure";
  fontSize?: CanvasFontSize;
  /** ソースに書かれた許可外の size。描画は fontSize のフォールバックを使い、選択 UI はこちらを見せる。 */
  invalidFontSize?: string;
  position: { x: number; y: number; width: number };
  /** 展開後ソースの `[...]` 範囲。host が strict map を通して editable 化する。 */
  sourceSpan: SourceSpan;
  editable?: boolean;
}

export interface RenderedDeck {
  title: string;
  frames: RenderedFrame[];
  /** `%% style` 領域から生成した CSS(CSS 変数)。ホストが <style> として注入する。 */
  css: string;
  /**
   * プレースホルダで描いた生ブロック(#81 の部分コンパイル対象)。key はプレースホルダの
   * data-raw-key と同じで、ホストはこの一覧からコンパイルし、できた画像を key で差し込む。
   */
  rawBlocks?: RawBlockRef[];
  /** 生ブロックを standalone でコンパイルするときに前置する定義(preamble-extra とマクロ)。 */
  fragmentPreamble?: string;
  /** HTML 編集プレビューで検出した診断。span は renderDeck に渡された文書の座標。 */
  diagnostics?: PreviewDiagnostic[];
  /** Shared browser checks use these original declarations for common assets. */
  decorationAssets?: {
    slot: DecorationSlot;
    span: SourceSpan;
    reference: string;
    frames: number[];
  }[];
}

/** ブラウザーを起動せずレンダラー自身が判定できる編集プレビューの診断。 */
export interface PreviewDiagnostic {
  /** KaTeX 未対応や描画例外を区別する安定したコード。 */
  code: "P001" | "P002" | "P003" | "P004";
  severity: "error" | "info";
  message: string;
  /** 1 始まりのフレーム番号。文書全体に関わる場合は null。 */
  frame: { number: number; label: string | null } | null;
  span: SourceSpan;
}

export interface PreviewSourceDiagnostic {
  category: "preview" | "image";
  code: PreviewDiagnostic["code"] | LayoutCode | "L004" | "L015" | "L023";
  severity: "error" | "info" | "warning";
  message: string;
  frame: PreviewDiagnostic["frame"];
  span: SourceSpan;
  reference?: string;
  /** 文書全体の装飾が実際に選ばれたフレーム。--frame の絞り込みにだけ使う。 */
  affectedFrames?: readonly number[];
}

/** 人間向け出力では、同じ場所から展開された画像参照も区別できるようにする。 */
export function previewDiagnosticMessage(
  diagnostic: Pick<PreviewSourceDiagnostic, "message" | "reference" | "affectedFrames"> & {
    code?: string;
  },
): string {
  const message =
    diagnostic.reference &&
    !diagnostic.message.includes(`画像 ${diagnostic.reference} が見つかりません`)
      ? `${diagnostic.message} (画像: ${diagnostic.reference})`
      : diagnostic.message;
  return diagnostic.code === "B001" && diagnostic.affectedFrames?.length
    ? `${message} (影響フレーム: ${diagnostic.affectedFrames.join(", ")})`
    : message;
}

export interface EditingPreviewOptions extends Pick<LintOptions, "fileExists"> {
  baseStyle?: PreviewStyle;
  /** Node/VS Code host が解決した、土台スタイルのアセットと診断元。 */
  baseAssets?: Partial<Record<"logo" | "background", PreviewAsset>>;
  replacedTemplateDiagnostics?: readonly TemplateImageDiagnostic[];
}

export interface TemplateImageDiagnostic {
  code: "L023";
  span: SourceSpan;
  message: string;
}

export type DecorationSlot = "logo" | "background" | "titleBackground";

export interface PreviewAsset {
  path: string;
  exists: boolean;
  /** テンプレート由来は L023、preamble-extra 由来は L004 として通知する。 */
  source: "template" | "preamble";
  span: SourceSpan;
  templatePath?: string;
  /** An exact declaration in the deck preamble, when known. */
  layoutSpan?: SourceSpan;
}

function decorationDiagnostics(
  doc: DeckDocument,
  options: EditingPreviewOptions,
  map: ExpansionMap,
  usedSlots: ReadonlyMap<DecorationSlot, ReadonlySet<number>>,
): PreviewSourceDiagnostic[] {
  const overrides = styleImageOverrides(doc);
  // %% style assets are already emitted through lintImageReferences with their
  // literal source spans (and therefore retain its extension Quick Fix).
  const logo = overrides.logo ? null : (options.baseAssets?.logo ?? null);
  const background = overrides.background ? null : (options.baseAssets?.background ?? null);
  const diagnostics = new Map<string, PreviewSourceDiagnostic>();
  for (const [slot, asset] of [
    ["logo", logo],
    ["background", background],
  ] as const) {
    const frames = usedSlots.get(slot);
    if (!frames || asset === null || asset.exists) continue;
    const identity = `${asset.source}:${asset.span.start}:${asset.span.end}:${asset.path}`;
    const prior = diagnostics.get(identity);
    if (prior) {
      prior.affectedFrames = [...new Set([...(prior.affectedFrames ?? []), ...frames])].sort(
        (a, b) => a - b,
      );
      continue;
    }
    const template = asset.source === "template";
    diagnostics.set(identity, {
      category: "image",
      code: template ? "L023" : "L004",
      severity: template ? "warning" : "error",
      message: template
        ? missingTemplateImageMessage(asset.templatePath ?? "", asset.path)
        : `プリアンブルが参照する画像 ${asset.path} が見つかりません`,
      // A decoration applies to the document rather than one source frame.
      frame: null,
      span: mapPreviewSpan(map, asset.span),
      reference: asset.path,
      affectedFrames: [...frames].sort((a, b) => a - b),
    });
  }
  return [...diagnostics.values()];
}

export function mapPreviewSpan(map: ExpansionMap, span: SourceSpan): SourceSpan {
  const exact = mapExpandedRangeToSourceExact(map, span);
  if (exact !== null) return exact;
  let start = Number.POSITIVE_INFINITY;
  let end = Number.NEGATIVE_INFINITY;
  for (const segment of map) {
    if (segment.expandedEnd <= span.start) continue;
    if (segment.expandedStart >= span.end) break;
    const from = segment.exact
      ? segment.sourceStart + Math.max(0, span.start - segment.expandedStart)
      : segment.sourceStart;
    const to = segment.exact
      ? segment.sourceEnd - Math.max(0, segment.expandedEnd - span.end)
      : segment.sourceEnd;
    start = Math.min(start, from);
    end = Math.max(end, to);
  }
  if (start <= end) return { start, end };
  const offset = mapExpandedToSource(map, span.start);
  return { start: offset, end: offset };
}

/** エディタと CLI で同じ展開、描画、位置付き診断を使う。 */
export function renderEditingPreview(
  source: string,
  optionsFor: (doc: DeckDocument) => EditingPreviewOptions = () => ({}),
) {
  const expanded = expandDeck(source);
  const options = optionsFor(expanded.doc);
  const usedDecorationSlots = new Map<DecorationSlot, Set<number>>();
  const rendered = renderDeck(expanded.doc, undefined, {
    ...(options.baseStyle ? { baseStyle: options.baseStyle } : {}),
    recoverFrameErrors: true,
    onDecoration: (slot, frameIndex) => {
      const frames = usedDecorationSlots.get(slot) ?? new Set<number>();
      frames.add(frameIndex);
      usedDecorationSlots.set(slot, frames);
    },
  });
  const renderingDiagnostics = (rendered.diagnostics ?? []).map((diagnostic) => ({
    ...diagnostic,
    span: mapPreviewSpan(expanded.map, diagnostic.span),
  }));
  const diagnostics: PreviewSourceDiagnostic[] = renderingDiagnostics.map((diagnostic) => ({
    ...diagnostic,
    category: "preview",
  }));
  const overrides = styleImageOverrides(expanded.doc);
  const selectedStyleEntries = [
    ["logo", usedDecorationSlots.has("logo") ? overrides.logo : undefined],
    ["background", usedDecorationSlots.has("background") ? overrides.background : undefined],
    [
      "titleBackground",
      usedDecorationSlots.has("titleBackground") ? overrides.titleBackground : undefined,
    ],
  ] as const;
  const activeStyleEntries = selectedStyleEntries
    .map(([, entry]) => entry)
    .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);
  const imageDiagnostics = previewImageDiagnostics(expanded.doc, options, activeStyleEntries);
  const seenImages = new Set<string>();
  for (const diagnostic of imageDiagnostics) {
    const frame = rendered.frames.find(
      (frame) =>
        diagnostic.span.start >= frame.sourceSpan.start &&
        diagnostic.span.start < frame.sourceSpan.end,
    );
    const span = mapPreviewSpan(expanded.map, diagnostic.span);
    // Different frames and image paths can map back to the same macro call.
    const key = JSON.stringify([
      diagnostic.code,
      frame?.index ?? null,
      span.start,
      span.end,
      diagnostic.reference ?? diagnostic.message,
    ]);
    if (seenImages.has(key)) continue;
    seenImages.add(key);
    const styleSlot = selectedStyleEntries.find(
      ([, entry]) =>
        entry?.span.start === diagnostic.span.start && entry.span.end === diagnostic.span.end,
    )?.[0];
    diagnostics.push({
      category: "image",
      code: diagnostic.code,
      severity: diagnostic.severity,
      message: diagnostic.message,
      frame: frame ? { number: frame.index, label: frame.label } : null,
      span,
      ...(diagnostic.reference ? { reference: diagnostic.reference } : {}),
      ...(styleSlot
        ? { affectedFrames: [...(usedDecorationSlots.get(styleSlot) ?? [])].sort((a, b) => a - b) }
        : {}),
    });
  }
  diagnostics.push(
    ...decorationDiagnostics(expanded.doc, options, expanded.map, usedDecorationSlots),
  );
  diagnostics.sort(
    (a, b) =>
      a.span.start - b.span.start || a.span.end - b.span.end || a.code.localeCompare(b.code),
  );
  const suppressedTemplateDiagnostics = (options.replacedTemplateDiagnostics ?? []).map(
    (diagnostic) => ({ ...diagnostic, span: mapPreviewSpan(expanded.map, diagnostic.span) }),
  );
  return {
    deck: {
      ...rendered,
      diagnostics: renderingDiagnostics,
      decorationAssets: selectedStyleEntries.flatMap(([slot, override]) => {
        const frames = usedDecorationSlots.get(slot);
        const asset =
          override ?? (slot === "titleBackground" ? undefined : options.baseAssets?.[slot]);
        if (!asset || !frames) return [];
        const span = "layoutSpan" in asset ? (asset.layoutSpan ?? asset.span) : asset.span;
        return [
          {
            slot,
            span: mapPreviewSpan(expanded.map, span),
            reference: asset.path,
            frames: [...frames],
          },
        ];
      }),
    },
    expansionMap: expanded.map,
    expandDiagnostics: expanded.diagnostics,
    diagnostics,
    suppressedTemplateDiagnostics,
  };
}

export interface RawBlockRef {
  key: string;
  tex: string;
  environment: string | null;
  mode?: "raw" | "figure" | "inline-math" | "display-math";
}

const DOCUMENT_CONTEXT_COMMAND =
  /\\(?:ref|eqref|pageref|autoref|cref|Cref|nameref|cite[a-zA-Z]*|label|tag|notag|nonumber|value|the(?:page|equation|framenumber)|insert[a-zA-Z]*|only|onslide|uncover|visible|invisible|alt|temporal|pause|framebreak|tableofcontents|titlepage|beamer[a-zA-Z]*)\b/;

const escapeHtml = (s: string) =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const KATEX_ERROR_COLOR_NAME = "--beamer-editor-katex-error";
const KATEX_ERROR_STYLE = new RegExp(
  String.raw` style="(?:[^"]*;)?color:var\(${KATEX_ERROR_COLOR_NAME}\);`,
);

/**
 * コンパイルしないと描けないもの(生ブロック・PDF 画像)の代わりに置く箱(#93)。Overleaf のドラフトモードと
 * 同じく中身は描かず、ラベル(環境名・ファイル名)だけを中央に出して場所を確保する。原文は title(ホバー)に残す。
 */
function placeholderHtml(
  classes: string,
  label: string,
  title: string,
  style: string,
  attrs: string,
): string {
  const tip = title.length > 400 ? `${title.slice(0, 400)}…` : title;
  return `<div class="${classes} placeholder"${attrs} style="${style}" title="${escapeHtml(tip)}"><span class="placeholder-label">${escapeHtml(label)}</span></div>`;
}

/** 大きさの指定が無いときの箱: 本文幅の 6 割、4:3。 */
const DEFAULT_PLACEHOLDER_WIDTH = 0.6;
/** `\\resizebox{0\\textwidth}` などで不可視の箱にならないよう、幅の下限。 */
const MIN_PLACEHOLDER_WIDTH = 0.05;

/**
 * 箱の style。幅は親(段組みなら段)に対する % で、高さは幅との比(aspect-ratio)で出す。
 * pt の絶対値にすると段組みの中で幅だけ縮んで高さが溢れるので、縦も CSS に解決させる。
 */
function placeholderStyle(widthFactor: number | null, aspectRatio: number | null): string {
  const width = Math.max(MIN_PLACEHOLDER_WIDTH, widthFactor ?? DEFAULT_PLACEHOLDER_WIDTH);
  const aspect = aspectRatio !== null && aspectRatio > 0 ? aspectRatio.toFixed(3) : "4 / 3";
  return `width:${(width * 100).toFixed(1)}%;aspect-ratio:${aspect}`;
}

/** 幅と高さの係数(どちらも行幅に対する比)から aspect-ratio。高さだけの指定なら既定幅との比。 */
function aspectOf(widthFactor: number | null, heightFactor: number | null): number | null {
  if (heightFactor === null || heightFactor <= 0) return null;
  return Math.max(MIN_PLACEHOLDER_WIDTH, widthFactor ?? DEFAULT_PLACEHOLDER_WIDTH) / heightFactor;
}

type WrapperUnit = "textwidth" | "linewidth" | "columnwidth" | "textheight" | "paperheight";
/** 外枠の大きさ指定 1 つ(係数と単位)。行幅への換算は描画側が段組みなどの文脈を見て行う。 */
interface WrapperLength {
  factor: number;
  unit: WrapperUnit;
}

const WRAPPER_UNIT = "(textwidth|linewidth|columnwidth|textheight|paperheight)";
const FACTOR = "([0-9]*\\.?[0-9]+)?";

/**
 * 生ブロックを包む外枠の大きさ指定を拾う。見るのは最初の `\\begin{` より前(`\\resizebox{0.8\\textwidth}{!}{`
 * や `\\includegraphics[width=…]` の部分)だけで、環境の中身(`\\node[text width=…, minimum height=…]` など)
 * は見ない。`width=` / `height=` はオプションのキー先頭(`[` か `,` の直後)にあるものだけを取る。
 * 係数と単位はそのまま返す(係数が省かれていれば 1)。指定が無ければ null。
 */
function placeholderSize(tex: string): {
  width: WrapperLength | null;
  height: WrapperLength | null;
} {
  const begin = tex.indexOf("\\begin{");
  const wrapper = begin === -1 ? tex : tex.slice(0, begin);
  const length = (match: RegExpExecArray | null): WrapperLength | null =>
    match === null
      ? null
      : { factor: match[1] ? Number(match[1]) : 1, unit: match[2] as WrapperUnit };
  const width =
    length(new RegExp(`\\\\resizebox\\{\\s*${FACTOR}\\\\${WRAPPER_UNIT}\\s*\\}`).exec(wrapper)) ??
    length(new RegExp(`[\\[,]\\s*width\\s*=\\s*${FACTOR}\\\\${WRAPPER_UNIT}`).exec(wrapper));
  const height =
    length(
      new RegExp(`\\\\resizebox\\{[^}]*\\}\\{\\s*${FACTOR}\\\\${WRAPPER_UNIT}\\s*\\}`).exec(
        wrapper,
      ),
    ) ?? length(new RegExp(`[\\[,]\\s*height\\s*=\\s*${FACTOR}\\\\${WRAPPER_UNIT}`).exec(wrapper));
  return { width, height };
}

const basename = (path: string): string => path.split(/[\\/]/).pop() ?? path;
const environmentOf = (tex: string): string | null => /\\begin\{([^}]+)\}/.exec(tex)?.[1] ?? null;

const NAMED_COLORS: Record<string, string> = {
  red: "#e74c3c",
  green: "#27ae60",
  blue: "#2e5cb8",
  cyan: "#00bcd4",
  magenta: "#d81b60",
  yellow: "#f1c40f",
  orange: "#e67e22",
  purple: "#8e44ad",
  violet: "#7c4dff",
  teal: "#00897b",
  olive: "#808000",
  brown: "#795548",
  pink: "#ec407a",
  lime: "#cddc39",
  gray: "#757575",
  darkgray: "#424242",
  lightgray: "#bdbdbd",
  black: "#000000",
  white: "#ffffff",
};

/** renderDeck の追加入力。 */
export interface RenderOptions {
  /**
   * テンプレート(.sty)や preamble-extra から抽出した土台のスタイル。デッキの `%% style` 領域が
   * これを上書きする(theme-design.md「テンプレートの読み込み」)。
   */
  baseStyle?: PreviewStyle;
  /** 編集プレビューでは一部のフレームが壊れても他を表示し続ける。 */
  recoverFrameErrors?: boolean;
  /** 実際に選んだ装飾スロット。preview-check の診断だけが利用する。 */
  onDecoration?: (slot: DecorationSlot, frameIndex: number) => void;
}

/** フレーム装飾の集約結果(同種の指定が複数あれば後の指定を使う)。 */
interface FrameDecorations {
  /** `%% style` の \decklogo(本文領域の座標)か、テンプレートの \logo(右下)か。 */
  logo: PreviewLogo | null;
  /** 全スライドの背景画像(テンプレートの \usebackgroundtemplate 等、または %% style の \deckbackground)。 */
  background: string | null;
  /** 表紙(\titlepage を含むフレーム)だけの背景画像(%% style の \deckbackground[title])。 */
  titleBackground: string | null;
  footerHtml: string | null;
}

/** 右下ロゴの幅(スライド幅に対する %)。指定が無ければ 8%。 */
function cornerLogoWidthPct(width: LengthSpec | null, metrics: Theme["metrics"]): number {
  if (!width) return 8;
  switch (width.unit) {
    case "pt":
      return (width.value / metrics.slideWidthPt) * 100;
    case "paperwidth":
      return width.value * 100;
    case "textwidth":
      return ((width.value * metrics.bodyAreaPt.width) / metrics.slideWidthPt) * 100;
  }
}

/** フォント family の CSS スタック(main は和文ローカルフォント、mono は Windows の Latin 等幅を挟んで総称へ落とす)。 */
function fontStack(slot: "main" | "mono", family: string): string {
  const name = sanitizeFontFamily(family);
  // main は和文のローカルフォントへフォールバックしてからサンス総称へ落とす
  // (プレビューは近似でよい。theme-design.md §4)。和文フォールバックは
  // Linux(Noto Sans CJK JP / Noto Sans JP)・macOS(Hiragino Sans)・Windows(Yu Gothic)を
  // 順に並べる。先頭 family と重複しても害はない。mono は指定名の後に MONO_FONT_FALLBACK を続ける。
  return slot === "mono"
    ? `"${name}", ${MONO_FONT_FALLBACK}`
    : `"${name}", "Noto Sans CJK JP", "Noto Sans JP", "Hiragino Sans", "Yu Gothic", sans-serif`;
}

/**
 * フォント family 名を CSS の `"..."` へ埋め込む前の最小サニタイズ。
 * `"`(引用符閉じ)・`\`(エスケープ)・改行(`\r` / `\n`)を除去して
 * CSS 文字列を壊されないようにする。出所は `\deckfont{...}` に限られる前提だが防御として。
 */
const sanitizeFontFamily = (family: string): string =>
  family.replaceAll('"', "").replaceAll("\\", "").replaceAll("\r", "").replaceAll("\n", "");

/** ブロックの CSS 変数名の接頭辞(`--deck-block-title-bg` / `--deck-block-alerted-title-bg` 等)。 */
const BLOCK_VAR_PREFIX: Record<PreviewBlockKind, string> = {
  normal: "--deck-block-",
  alerted: "--deck-block-alerted-",
  example: "--deck-block-example-",
};

function relativeLuminance(hex: string): number {
  const channel = (index: number) => {
    const srgb = Number.parseInt(hex.slice(index, index + 2), 16) / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4);
}

/** 背景とのコントラスト比が高い黒または白を返す。 */
function contrastForeground(background: string): "000000" | "FFFFFF" {
  const luminance = relativeLuminance(background);
  const black = (luminance + 0.05) / 0.05;
  const white = 1.05 / (luminance + 0.05);
  return black >= white ? "000000" : "FFFFFF";
}

/** 解釈不能な bg は fg を隠し、解釈不能な fg は既知の bg と対比する色へ近似する。 */
function blockForeground(
  foreground: string | null | false | undefined,
  background: string | null | false | undefined,
  fallback?: string,
): string | undefined {
  if (background === false) return fallback;
  if (foreground === false && typeof background === "string")
    return `#${contrastForeground(background)}`;
  if (typeof foreground === "string") return `#${foreground}`;
  return fallback;
}

function blockColorVars(blocks: PreviewBlockStyle | undefined): string[] {
  const vars: string[] = [];
  for (const kind of ["normal", "alerted", "example"] as const) {
    const colors = blocks?.colors[kind];
    if (!colors) continue;
    const prefix = BLOCK_VAR_PREFIX[kind];
    const titleForeground = blockForeground(
      colors.titleFg,
      colors.titleBg,
      colors.titleParentCleared ? "var(--deck-text, #000)" : undefined,
    );
    if (titleForeground) vars.push(`${prefix}title-fg: ${titleForeground};`);
    if (colors.titleBg) vars.push(`${prefix}title-bg: #${colors.titleBg};`);
    const bodyForeground = blockForeground(colors.bodyFg, colors.bodyBg);
    if (bodyForeground) vars.push(`${prefix}body-fg: ${bodyForeground};`);
    if (colors.bodyBg) vars.push(`${prefix}body-bg: #${colors.bodyBg};`);
  }
  return vars;
}

/**
 * ブロックの見た目のクラス(帯・箱・角丸・影)。指定が無ければ空文字で、マークアップは従来どおり。
 * 帯・箱は bg が書かれた部位だけに付け、角丸・影は帯か箱があるときだけ付ける。
 */
function blockShapeClasses(blocks: PreviewBlockStyle | undefined, kind: PreviewBlockKind): string {
  const colors = blocks?.colors[kind];
  const classes: string[] = [];
  if (colors?.titleBg) classes.push("block-title-filled");
  if (colors?.bodyBg) classes.push("block-body-filled");
  if (classes.length > 0 && blocks?.shape?.rounded) {
    classes.push("block-rounded");
    if (blocks.shape.shadow) classes.push("block-shadow");
  }
  return classes.map((name) => ` ${name}`).join("");
}

/**
 * 土台スタイル(テンプレート / preamble-extra 由来)と `%% style` 領域から CSS 変数ブロックを
 * 生成する。`%% style` が土台を上書きする。エントリが無ければ空文字。
 */
export function styleCssOf(doc: DeckDocument, baseStyle?: PreviewStyle): string {
  const colors = new Map<string, string>(Object.entries(baseStyle?.colors ?? {}));
  const fonts = new Map<"main" | "mono", string>();
  if (baseStyle?.fonts.main) fonts.set("main", baseStyle.fonts.main);
  if (baseStyle?.fonts.mono) fonts.set("mono", baseStyle.fonts.mono);
  for (const entry of doc.style.entries) {
    if (entry.type === "styleColor") colors.set(entry.role, entry.hex);
    else if (entry.type === "styleFont") fonts.set(entry.slot, entry.family);
  }
  const vars: string[] = [];
  for (const [role, hex] of colors) vars.push(`--deck-${role}: #${hex};`);
  for (const [slot, family] of fonts) vars.push(`--deck-font-${slot}: ${fontStack(slot, family)};`);
  vars.push(...blockColorVars(baseStyle?.blocks));
  return vars.length > 0 ? `.slide {\n  ${vars.join("\n  ")}\n}` : "";
}

class FrameRenderer {
  /** 現在の \pause 通過数。要素の data-min に反映する。 */
  private pauseCount = 0;
  /** 今描いている場所の行幅(本文幅に対する比)。段組みの中では段の幅になる。 */
  private linewidthFactor = 1;
  /** フレーム内で観測したオーバーレイの最大ステップ。 */
  private maxStep = 1;

  private readonly decorations: FrameDecorations = {
    logo: null,
    background: null,
    titleBackground: null,
    footerHtml: null,
  };
  private canvasElements: RenderedCanvasElement[] = [];
  /** 土台スタイルのブロックの配色と形(preamble-extra の \setbeamercolor{block title} 等)。 */
  private readonly blockStyle: PreviewBlockStyle | undefined;
  /** 描画中フレームの各フロー要素が「自由配置にする」候補になれるか(core と同じ判定)。 */
  private detachStatuses: Map<BlockNode, DetachStatus> = new Map();

  /** プレースホルダで描いた生ブロック(key → 参照)。renderDeck が RenderedDeck.rawBlocks に出す。 */
  readonly rawBlocks = new Map<string, RawBlockRef>();
  /** 生ブロックの standalone 前置き。キャッシュキーにも入る(定義変更で古い画像が残らない)。 */
  readonly fragmentPreamble: string;
  readonly diagnostics: PreviewDiagnostic[] = [];
  private currentFrame: PreviewDiagnostic["frame"] = null;

  constructor(
    private readonly doc: DeckDocument,
    private readonly theme: Theme,
    baseStyle?: PreviewStyle,
    private readonly onDecoration?: RenderOptions["onDecoration"],
  ) {
    this.fragmentPreamble = fragmentPreambleOf(doc);
    this.blockStyle = baseStyle?.blocks;
    // 土台(テンプレート / preamble-extra)を先に置き、%% style 領域で上書きする。
    const { logo, background, titleBackground } = styleImageOverrides(doc);
    if (logo) {
      const { x, y, width } = logo.position;
      this.decorations.logo = { path: logo.path, placement: { kind: "canvas", x, y, width } };
    } else {
      this.decorations.logo = baseStyle?.logo ?? null;
    }
    this.decorations.background = background?.path ?? baseStyle?.background?.path ?? null;
    this.decorations.titleBackground = titleBackground?.path ?? null;
    if (baseStyle?.footer !== undefined) this.decorations.footerHtml = escapeHtml(baseStyle.footer);
    // TeX の \deckfooter は後の宣言で上書きされる。先に各候補を描画すると、
    // 上書き済みの候補からもプレビュー診断が残るため、有効な最後の候補だけを描画する。
    const footer = [...doc.style.entries].reverse().find((entry) => entry.type === "styleFooter");
    if (footer?.type === "styleFooter")
      this.decorations.footerHtml = this.renderInlines(footer.text);
  }

  private math(tex: string, displayMode: boolean, span: SourceSpan): string {
    const options = { displayMode, output: "html" as const };
    try {
      try {
        // Unknown commands can throw, but commands rejected by the default trust
        // policy can render in errorColor even in strict mode. A marker separates
        // these fallbacks from authored colors. Only ordinary KaTeX HTML is returned.
        const html = katex.renderToString(tex, {
          ...options,
          throwOnError: true,
          errorColor: `var(${KATEX_ERROR_COLOR_NAME})`,
        });
        if (!KATEX_ERROR_STYLE.test(html)) return html;
      } catch (error) {
        if (!(error instanceof katex.ParseError)) throw error;
      }
      this.diagnostics.push({
        code: "P001",
        severity: "info",
        message: "KaTeX がこの数式命令を描画できません。PDF で組版を確認してください",
        frame: this.currentFrame,
        span,
      });
      const fallback = katex.renderToString(tex, { ...options, throwOnError: false });
      const mode = displayMode ? "display-math" : "inline-math";
      return `<span class="math-fragment" title="KaTeX 未対応の数式"${this.fragmentAttrs(tex, null, mode)}>${fallback}</span>`;
    } catch (error) {
      this.diagnostics.push({
        code: "P002",
        severity: "error",
        message: `数式の描画中に例外が発生しました: ${error instanceof Error ? error.message : String(error)}`,
        frame: this.currentFrame,
        span,
      });
      return `<code class="math-error">${escapeHtml(tex)}</code>`;
    }
  }

  private rawPreviewDiagnostic(span: SourceSpan): void {
    this.diagnostics.push({
      code: "P003",
      severity: "info",
      message:
        "この LaTeX は HTML 編集プレビューでは完全には表示できません。PDF で組版を確認してください",
      frame: this.currentFrame,
      span,
    });
  }

  /**
   * ロゴ・フッターのオーバーレイ(TeX 側の背景テンプレートに対応)。
   * .slide 直下の先頭に入れ、CSS の z-index で本文の背面に置く。
   */
  private renderDecorations(frameIndex: number, frameTotal: number, isTitleFrame: boolean): string {
    let out = "";
    const { slideWidthPt, slideHeightPt, bodyAreaPt: body } = this.theme.metrics;
    // 背景画像は最背面。PDF は <img> で出せないので出さない(Phase 6 のコンパイル画像待ち)。
    // 表紙では表紙用の背景があればそちらを優先する(TeX 側の \deckbackground[title] と同じ)。
    const background =
      (isTitleFrame ? this.decorations.titleBackground : null) ?? this.decorations.background;
    if (background) {
      this.onDecoration?.(
        isTitleFrame && this.decorations.titleBackground ? "titleBackground" : "background",
        frameIndex,
      );
      if (!background.toLowerCase().endsWith(".pdf")) {
        const title = isTitleFrame && this.decorations.titleBackground;
        out += `<img class="deck-background" src="${escapeHtml(background)}"${title ? ' data-layout-decoration="titleBackground"' : ""}>`;
      }
    }
    const logo = this.decorations.logo;
    if (logo) {
      this.onDecoration?.("logo", frameIndex);
      let pos: string;
      if (logo.placement.kind === "canvas") {
        const { x, y, width } = logo.placement;
        const leftPct = (((body.left + x * body.width) / slideWidthPt) * 100).toFixed(2);
        const topPct = (((body.top + y * body.height) / slideHeightPt) * 100).toFixed(2);
        const widthPct = (((width * body.width) / slideWidthPt) * 100).toFixed(2);
        pos = `left:${leftPct}%;top:${topPct}%;width:${widthPct}%`;
      } else {
        // \logo の既定配置(default テーマ)は右下。
        const widthPct = cornerLogoWidthPct(logo.placement.width, this.theme.metrics).toFixed(2);
        pos = `right:2%;bottom:3%;width:${widthPct}%`;
      }
      out += logo.path.toLowerCase().endsWith(".pdf")
        ? `<div class="deck-logo image-placeholder" style="${pos}">PDF ロゴ: ${escapeHtml(logo.path)}</div>`
        : `<img class="deck-logo" src="${escapeHtml(logo.path)}" style="${pos}">`;
    }
    const footerHtml = this.decorations.footerHtml;
    if (footerHtml !== null) {
      out += `<div class="deck-footer"><span>${footerHtml}</span><span>${frameIndex} / ${frameTotal}</span></div>`;
    }
    return out;
  }

  private overlayAttrs(overlay: ListItemNode["overlay"]): string {
    let attrs = "";
    if (this.pauseCount > 0) attrs += ` data-min="${this.pauseCount + 1}"`;
    if (overlay) {
      const parts = overlay.ranges.map((r) => `${r.from}-${r.to === null ? "" : r.to}`);
      attrs += ` data-overlay="${parts.join(",")}"`;
      for (const r of overlay.ranges) {
        this.maxStep = Math.max(this.maxStep, r.from, r.to ?? r.from);
      }
    }
    return attrs;
  }

  renderInlines(nodes: InlineNode[]): string {
    let out = "";
    for (const node of nodes) {
      switch (node.type) {
        case "text":
          out += escapeHtml(node.value);
          break;
        case "styled": {
          const inner = this.renderInlines(node.children);
          if (node.style === "textbf") out += `<strong>${inner}</strong>`;
          else if (node.style === "emph") out += `<em>${inner}</em>`;
          else if (node.style === "textit") out += `<span class="it">${inner}</span>`;
          else if (node.style === "texttt") out += `<code>${inner}</code>`;
          else out += `<span class="alert">${inner}</span>`;
          break;
        }
        case "colorText": {
          const supportedColor = Object.hasOwn(NAMED_COLORS, node.color)
            ? NAMED_COLORS[node.color]
            : undefined;
          if (!supportedColor) {
            this.diagnostics.push({
              code: "P004",
              severity: "info",
              message: `TeX の色名 ${node.color} は HTML 編集プレビューで解決できません。CSS の代替表示があっても PDF で組版を確認してください`,
              frame: this.currentFrame,
              span: node.span,
            });
          }
          // Preserve the browser fallback for custom CSS color names. It can be useful,
          // but is not a reliable rendering of a TeX color definition.
          const color = supportedColor ?? node.color;
          out += `<span style="color:${escapeHtml(color)}">${this.renderInlines(node.children)}</span>`;
          break;
        }
        case "url":
          out += `<a class="url" href="${escapeHtml(node.url)}">${escapeHtml(node.url)}</a>`;
          break;
        case "href":
          out += `<a class="url" href="${escapeHtml(node.url)}">${this.renderInlines(node.children)}</a>`;
          break;
        case "lineBreak":
          out += "<br>";
          break;
        case "inlineMath":
          out += this.math(node.tex, false, node.span);
          break;
        case "rawInline":
          this.rawPreviewDiagnostic(node.span);
          out += `<span class="raw-inline" title="サブセット外(生ブロック)">${escapeHtml(node.tex)}</span>`;
          break;
      }
    }
    return out;
  }

  renderBlocks(blocks: BlockNode[]): string {
    let out = "";
    for (const block of blocks) out += this.renderBlock(block);
    return out;
  }

  /**
   * \item の中身。段落を <p>(ブロック)にするとリストマーカーと本文が
   * 別の行に分かれてしまうため、段落はインラインの span として描画する。
   */
  private renderListItemChildren(blocks: BlockNode[]): string {
    let out = "";
    let prevParagraph = false;
    for (const block of blocks) {
      if (block.type === "paragraph") {
        const figure = this.figurePlaceholder(block);
        if (figure) {
          out += figure;
          prevParagraph = false;
          continue;
        }
        out += `${prevParagraph ? "<br>" : ""}<span${this.overlayAttrs(null)}>${this.renderInlines(block.children)}</span>`;
        prevParagraph = true;
      } else {
        out += this.renderBlock(block);
        prevParagraph = false;
      }
    }
    return out;
  }

  /**
   * 「自由配置にする」で deckcanvas へ移せるフロー要素に、ui が右クリック位置から候補を
   * 拾うための識別属性を付ける(span は展開後ソース。host が元ソースへ戻す)。
   */
  private flowBlockAttrs(block: BlockNode): string {
    const status = this.detachStatuses.get(block);
    if (!status) return "";
    const attrs = ` data-flow-block="${block.type}" data-source-start="${block.span.start}" data-source-end="${block.span.end}"`;
    // 候補にできない要素にも理由を付け、ui が「できない理由」をメニューに出せるようにする。
    return status.eligible ? attrs : `${attrs} data-detach-blocked="${status.reason}"`;
  }

  private renderBlock(block: BlockNode): string {
    switch (block.type) {
      case "paragraph":
        return (
          this.figurePlaceholder(block) ??
          `<p${this.flowBlockAttrs(block)}${this.overlayAttrs(null)}>${this.renderInlines(block.children)}</p>`
        );
      case "list": {
        const tag = block.kind === "itemize" ? "ul" : "ol";
        const flow = this.flowBlockAttrs(block);
        const items = block.items
          .map(
            (item) =>
              `<li${this.overlayAttrs(item.overlay)}>${this.renderListItemChildren(item.children)}</li>`,
          )
          .join("");
        return `<${tag}${flow}>${items}</${tag}>`;
      }
      case "columns": {
        const cols = block.columns
          .map((c) => {
            // 段の中では行幅が段の幅になる。固定長(\\textheight など)を比にするときの分母。
            const outer = this.linewidthFactor;
            this.linewidthFactor = outer * (c.width.factor > 0 ? c.width.factor : 1);
            const inner = this.renderBlocks(c.children);
            this.linewidthFactor = outer;
            return `<div class="col" style="width:${(c.width.factor * 100).toFixed(1)}%">${inner}</div>`;
          })
          .join("");
        return `<div class="columns${block.topAligned ? " top" : ""}"${this.flowBlockAttrs(block)}>${cols}</div>`;
      }
      case "blockEnv": {
        const kind: PreviewBlockKind =
          block.kind === "alertblock"
            ? "alerted"
            : block.kind === "exampleblock"
              ? "example"
              : "normal";
        const kindClass =
          (kind === "alerted"
            ? "beamer-block alert"
            : kind === "example"
              ? "beamer-block example"
              : "beamer-block") + blockShapeClasses(this.blockStyle, kind);
        return (
          `<div class="${kindClass}"${this.flowBlockAttrs(block)}${this.overlayAttrs(block.overlay)}>` +
          `<div class="block-title">${this.renderInlines(block.title)}</div>` +
          `<div class="block-body">${this.renderBlocks(block.children)}</div></div>`
        );
      }
      case "center":
        return `<div class="center"${this.flowBlockAttrs(block)}>${this.renderBlocks(block.children)}</div>`;
      case "table": {
        const rules = block.rows.filter((r) => r.type === "tableRule").length;
        let html = `<table class="tabular${rules > 0 ? " booktabs" : ""}"${this.flowBlockAttrs(block)}>`;
        for (const row of block.rows) {
          if (row.type === "tableRule") {
            html += `<tr class="rule ${row.rule}"><td colspan="${block.columns.length}"></td></tr>`;
          } else {
            html += "<tr>";
            row.cells.forEach((cell, i) => {
              const align =
                block.columns[i] === "r" ? "right" : block.columns[i] === "c" ? "center" : "left";
              html += `<td style="text-align:${align}">${this.renderInlines(cell)}</td>`;
            });
            html += "</tr>";
          }
        }
        return `${html}</table>`;
      }
      case "image": {
        const width = block.width ? `width:${(block.width.factor * 100).toFixed(1)}%` : "";
        const flow = this.flowBlockAttrs(block);
        if (block.path.toLowerCase().endsWith(".pdf")) {
          // PDF は Webview で描けないので、部分コンパイル(#81)までは箱で場所だけ確保する。
          // width / height はどちらも行幅基準(DimFactor)なので、そのまま比にできる。
          return placeholderHtml(
            "image-placeholder",
            basename(block.path),
            block.path,
            placeholderStyle(
              block.width?.factor ?? null,
              aspectOf(block.width?.factor ?? null, block.height?.factor ?? null),
            ),
            `${flow}${this.overlayAttrs(null)}`,
          );
        }
        return `<img${flow} src="${escapeHtml(block.path)}" style="${width}"${this.overlayAttrs(null)}>`;
      }
      case "displayMath": {
        // align 系は KaTeX では aligned 環境として描画する(& と \\ を解釈させる)
        const tex =
          block.kind === "align" || block.kind === "align*"
            ? `\\begin{aligned}${block.tex}\n\\end{aligned}`
            : `${block.tex}\n`;
        return `<div class="display-math"${this.flowBlockAttrs(block)}${this.overlayAttrs(null)}>${this.math(tex, true, block.span)}</div>`;
      }
      case "pause":
        this.pauseCount++;
        this.maxStep = Math.max(this.maxStep, this.pauseCount + 1);
        return "";
      case "titlePage":
        return this.renderTitlePage();
      case "tableOfContents":
        return this.renderToc();
      case "canvas":
        return this.renderCanvas(block);
      case "rawBlock": {
        const status = this.detachStatuses.get(block);
        const natural = this.naturalWidthAttrs(block.tex, status?.eligible === true);
        return this.rawBlockPlaceholder(
          block.tex,
          block.environment,
          block.span,
          `${this.flowBlockAttrs(block)}${this.overlayAttrs(null)}${natural}`,
          status?.eligible ? "figure" : "raw",
        );
      }
    }
  }

  /** 生 LaTeX の箱を診断し、部分コンパイルに登録して data-raw-key 属性を返す。 */
  private rawKeyAttr(
    tex: string,
    environment: string | null,
    span: SourceSpan,
    mode: "raw" | "figure" = "raw",
  ): string {
    this.rawPreviewDiagnostic(span);
    return this.fragmentAttrs(tex, environment, mode);
  }

  private fragmentAttrs(
    tex: string,
    environment: string | null,
    mode: NonNullable<RawBlockRef["mode"]>,
  ): string {
    if (DOCUMENT_CONTEXT_COMMAND.test(blankComments(tex))) return ' data-raw-context="true"';
    const key = rawFragmentKey(tex, this.fragmentPreamble, mode);
    if (!this.rawBlocks.has(key)) this.rawBlocks.set(key, { key, tex, environment, mode });
    return ` data-raw-key="${key}"${mode === "inline-math" ? ' data-raw-inline="true"' : ""}`;
  }

  /**
   * 外枠の長さを、今の行幅(段組みなら段の幅)に対する比にする。箱の幅は親基準の % で、高さは幅との比
   * (aspect-ratio)で出すため、行幅系の単位はそのまま比になり段に追従する。\\textheight / \\paperheight は
   * 段の幅と無関係な固定長なので、段の幅で割って段の中でも同じ高さに見せる。
   */
  private lengthInLinewidth(length: WrapperLength | null): number | null {
    if (length === null) return null;
    const { bodyAreaPt: body, slideHeightPt } = this.theme.metrics;
    switch (length.unit) {
      case "textheight":
        return (length.factor * body.height) / body.width / this.linewidthFactor;
      case "paperheight":
        return (length.factor * slideHeightPt) / body.width / this.linewidthFactor;
      default:
        return length.factor;
    }
  }

  /** 生ブロック(またはそれを包んだ生インライン)の箱。大きさは外枠の指定から、今の行幅を基準に決める。 */
  private rawBlockPlaceholder(
    tex: string,
    environment: string | null,
    span: SourceSpan,
    attrs: string,
    mode: "raw" | "figure" = "raw",
  ): string {
    const size = placeholderSize(tex);
    const width = this.lengthInLinewidth(size.width);
    return placeholderHtml(
      "raw-block",
      environment ?? "生 LaTeX",
      tex,
      placeholderStyle(width, aspectOf(width, this.lengthInLinewidth(size.height))),
      `${attrs}${this.rawKeyAttr(tex, environment, span, mode)}`,
    );
  }

  /** 外枠で幅を指定していない flow 図だけ、PDF の自然幅で置換する。 */
  private naturalWidthAttrs(tex: string, detachable: boolean): string {
    if (!detachable || placeholderSize(tex).width !== null) return "";
    return ` data-raw-natural-width="true" data-raw-body-width-pt="${this.theme.metrics.bodyAreaPt.width.toFixed(3)}"`;
  }

  /**
   * `\\resizebox{…}{!}{\\begin{tikzpicture}…}` のように、環境を命令で包んだものは段落内の生インラインになる。
   * 図として置かれているので、生ブロックと同じ箱にする(原文を本文に流し込まない)。段落がブロックとして
   * 出るときも \\item の中で出るときも、この同じ判定を通す。図でなければ null。
   */
  private figurePlaceholder(block: ParagraphNode): string | null {
    const figure = figureLikeRawInline(block.children);
    if (!figure) return null;
    const status = this.detachStatuses.get(block);
    const natural = this.naturalWidthAttrs(figure.tex, status?.eligible === true);
    return this.rawBlockPlaceholder(
      figure.tex,
      environmentOf(figure.tex),
      figure.span,
      `${this.flowBlockAttrs(block)}${this.overlayAttrs(null)}${natural}`,
      "figure",
    );
  }

  private renderCanvas(block: CanvasNode): string {
    const { slideWidthPt, slideHeightPt, bodyAreaPt: body } = this.theme.metrics;
    const left = (body.left / slideWidthPt) * 100;
    const top = (body.top / slideHeightPt) * 100;
    const width = (body.width / slideWidthPt) * 100;
    const height = (body.height / slideHeightPt) * 100;
    let html = `<div class="canvas" style="left:${left.toFixed(3)}%;top:${top.toFixed(3)}%;width:${width.toFixed(3)}%;height:${height.toFixed(3)}%">`;
    // ドラッグ対象の descriptor。ID は種類ごとの連番で、frame 内で一意になる。
    const describe = (
      kind: RenderedCanvasElement["kind"],
      position: { x: number; y: number; width: number; span: SourceSpan },
      fontSize?: CanvasFontSize,
      invalidFontSize?: string,
    ): string => {
      const count = this.canvasElements.filter((element) => element.kind === kind).length;
      const id = `canvas-${kind}-${count}`;
      this.canvasElements.push({
        id,
        kind,
        position: { x: position.x, y: position.y, width: position.width },
        sourceSpan: position.span,
        ...(fontSize === undefined ? {} : { fontSize }),
        ...(invalidFontSize === undefined ? {} : { invalidFontSize }),
      });
      return ` data-canvas-element-id="${id}" data-canvas-element-kind="${kind}"`;
    };
    for (const item of block.items) {
      const posStyle = (x: number, y: number, w: number) =>
        `left:${(x * 100).toFixed(2)}%;top:${(y * 100).toFixed(2)}%;width:${(w * 100).toFixed(2)}%`;
      if (item.type === "canvasText") {
        const attrs = describe("text", item.position, item.size, item.invalidSize?.value);
        html += `<div class="canvas-item canvas-text"${attrs} style="${posStyle(item.position.x, item.position.y, item.position.width)};font-size:${this.theme.fontSizesPt[item.size]}pt">${this.renderBlocks(item.children)}</div>`;
      } else if (item.type === "canvasImage") {
        const attrs = describe("image", item.position);
        if (item.path.toLowerCase().endsWith(".pdf")) {
          html += placeholderHtml(
            "canvas-item image-placeholder",
            basename(item.path),
            item.path,
            `${posStyle(item.position.x, item.position.y, item.position.width)};aspect-ratio:4 / 3`,
            attrs,
          );
        } else {
          html += `<img class="canvas-item"${attrs} src="${escapeHtml(item.path)}" style="${posStyle(item.position.x, item.position.y, item.position.width)}">`;
        }
      } else if (item.type === "canvasFigure") {
        // 中身は部分コンパイル画像(#81)で描き、縦横比はその画像から決まる(#191)。
        const environment = environmentOf(item.tex);
        html += placeholderHtml(
          "canvas-item canvas-figure",
          environment ?? "deckfigure",
          item.tex,
          `${posStyle(item.position.x, item.position.y, item.position.width)};aspect-ratio:4 / 3`,
          `${describe("figure", item.position)}${this.rawKeyAttr(item.tex, environment, item.span, "figure")}`,
        );
      } else {
        html += placeholderHtml(
          "canvas-item raw-block",
          environmentOf(item.tex) ?? "生 LaTeX",
          item.tex,
          "width:30%;aspect-ratio:4 / 3",
          this.rawKeyAttr(item.tex, environmentOf(item.tex), item.span),
        );
      }
    }
    return `${html}</div>`;
  }

  private metaText(field: { value: InlineNode[] } | undefined): string {
    return field ? this.renderInlines(field.value) : "";
  }

  private renderTitlePage(): string {
    const m = this.doc.metadata;
    return (
      '<div class="titlepage">' +
      `<div class="tp-title">${this.metaText(m.title)}</div>` +
      (m.subtitle ? `<div class="tp-subtitle">${this.metaText(m.subtitle)}</div>` : "") +
      (m.author ? `<div class="tp-author">${this.metaText(m.author)}</div>` : "") +
      (m.institute ? `<div class="tp-institute">${this.metaText(m.institute)}</div>` : "") +
      (m.date ? `<div class="tp-date">${this.metaText(m.date)}</div>` : "") +
      "</div>"
    );
  }

  private renderToc(): string {
    const items = this.doc.body
      .filter((el) => el.type === "section")
      .map((s) => `<li class="${s.level}">${this.renderInlines(s.title)}</li>`)
      .join("");
    return `<ol class="toc">${items}</ol>`;
  }

  renderFrame(
    frame: FrameNode,
    frameIndex: number,
    frameTotal: number,
  ): { html: string; stepCount: number; canvasElements: RenderedCanvasElement[] } {
    this.currentFrame = { number: frameIndex, label: frame.options.label };
    this.pauseCount = 0;
    this.maxStep = 1;
    this.linewidthFactor = 1;
    this.canvasElements = [];
    this.detachStatuses = detachStatusesOf(frame);
    const body = this.renderBlocks(frame.body);
    const title =
      frame.title && frame.title.length > 0
        ? `<div class="frametitle">${this.renderInlines(frame.title)}</div>`
        : "";
    const isTitleFrame = frame.body.some((block) => block.type === "titlePage");
    return {
      html: `<div class="slide${frame.options.plain ? " plain" : ""}">${this.renderDecorations(frameIndex, frameTotal, isTitleFrame)}${title}<div class="slide-body">${body}</div></div>`,
      stepCount: this.maxStep,
      canvasElements: this.canvasElements,
    };
  }

  renderRawFrame(frame: RawFrameNode, frameIndex: number, frameTotal: number): string {
    this.currentFrame = { number: frameIndex, label: frame.label };
    this.rawPreviewDiagnostic(frame.span);
    // 解釈不能フレームでも、\titlepage を含むなら表紙として背景を選ぶ。
    const isTitleFrame = /\\titlepage(?![A-Za-z@])/.test(frame.tex);
    return (
      `<div class="slide raw-frame">${this.renderDecorations(frameIndex, frameTotal, isTitleFrame)}` +
      `<div class="frametitle">${escapeHtml(frame.title ?? "(生フレーム)")}</div>` +
      '<div class="slide-body"><div class="raw-block"><div class="raw-badge">解釈不能フレーム(一覧・並べ替えのみ可能。プレビューは Phase 6 で画像に)</div>' +
      `<pre>${escapeHtml(frame.tex)}</pre></div></div></div>`
    );
  }
}

function inlineToPlain(nodes: InlineNode[]): string {
  let out = "";
  for (const n of nodes) {
    switch (n.type) {
      case "text":
        out += n.value;
        break;
      case "styled":
      case "colorText":
      case "href":
        out += inlineToPlain(n.children);
        break;
      case "url":
        out += n.url;
        break;
      case "inlineMath":
        out += `$${n.tex}$`;
        break;
      case "rawInline":
        out += n.tex;
        break;
      case "lineBreak":
        out += " ";
        break;
    }
  }
  return out;
}

// renderer 利用者との既存互換を保つ。実装の唯一の所有者は core。
export { frameTitleText } from "@beamer-editor/core";

/** デッキ全体を描画する。 */
export function renderDeck(
  doc: DeckDocument,
  theme: Theme = DEFAULT_THEME,
  options: RenderOptions = {},
): RenderedDeck {
  const renderer = new FrameRenderer(doc, theme, options.baseStyle, options.onDecoration);
  const allFrames = framesOf(doc);
  const total = allFrames.length;
  const frames: RenderedFrame[] = allFrames.map((frame, i) => {
    try {
      if (frame.type === "rawFrame") {
        return {
          index: i + 1,
          label: frame.label,
          titleText: frameTitleText(frame, i + 1),
          html: renderer.renderRawFrame(frame, i + 1, total),
          sourceSpan: frame.span,
          stepCount: 1,
          isRaw: true,
          canvasElements: [],
        };
      }
      const { html, stepCount, canvasElements } = renderer.renderFrame(frame, i + 1, total);
      return {
        index: i + 1,
        label: frame.options.label,
        titleText: frameTitleText(frame, i + 1),
        html,
        sourceSpan: frame.span,
        stepCount,
        isRaw: false,
        ...(frame.options.allowframebreaks ? { allowFrameBreaks: true } : {}),
        canvasElements,
      };
    } catch (error) {
      if (!options.recoverFrameErrors) throw error;
      const label = frame.type === "rawFrame" ? frame.label : frame.options.label;
      renderer.diagnostics.push({
        code: "P002",
        severity: "error",
        message: `フレームの描画中に例外が発生しました: ${error instanceof Error ? error.message : String(error)}`,
        frame: { number: i + 1, label },
        span: frame.span,
      });
      return {
        index: i + 1,
        label,
        titleText: frameTitleText(frame, i + 1),
        html: `<div class="slide"><div class="slide-body"><code class="math-error">描画に失敗しました</code></div></div>`,
        sourceSpan: frame.span,
        stepCount: 1,
        isRaw: frame.type === "rawFrame",
        canvasElements: [],
      };
    }
  });
  return {
    title: doc.metadata.title ? inlineToPlain(doc.metadata.title.value) : "(無題のデッキ)",
    frames,
    css: styleCssOf(doc, options.baseStyle),
    rawBlocks: [...renderer.rawBlocks.values()],
    fragmentPreamble: renderer.fragmentPreamble,
    diagnostics: renderer.diagnostics,
  };
}
