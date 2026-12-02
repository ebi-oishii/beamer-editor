import { readFileSync } from "node:fs";
import { join } from "node:path";
import { extractPreviewStyle, framesOf, mergePreviewStyles, parseDeck } from "@beamer-editor/core";
import { describe, expect, it } from "vitest";
import { MONO_FONT_FALLBACK } from "../src/font-stack.js";
import { frameTitleText, renderDeck, renderEditingPreview } from "../src/render.js";
import { DEFAULT_THEME } from "../src/theme.js";

const fixture = (name: string) => readFileSync(join(__dirname, "../../../fixtures", name), "utf8");

describe("renderDeck: basic.slide.tex", () => {
  const source = fixture("basic.slide.tex");
  const deck = renderDeck(parseDeck(source));

  it("15 フレームが描画される", () => {
    expect(deck.frames).toHaveLength(15);
    expect(deck.title).toBe("A Tiny Study of Deck Editing");
  });

  it("タイトルページにメタデータが出る", () => {
    expect(deck.frames[0]?.html).toContain("tp-title");
    expect(deck.frames[0]?.html).toContain("Beamer Editor Team");
  });

  it("数式が KaTeX で HTML になる", () => {
    const mathFrame = deck.frames[9];
    expect(mathFrame?.html).toContain("katex");
  });

  it("オーバーレイのステップ数が計算される", () => {
    const stepsFrame = deck.frames[3]; // <2,4> があるので 4 ステップ
    expect(stepsFrame?.stepCount).toBe(4);
    const pauseFrame = deck.frames[4]; // \pause 1 回 → 2 ステップ
    expect(pauseFrame?.stepCount).toBe(2);
  });

  it("画像が img タグになる", () => {
    expect(deck.frames[7]?.html).toContain('src="assets/logo.png"');
  });

  it("元ソース上のフレーム範囲を引き継ぐ", () => {
    const first = deck.frames[0];
    expect(first).toBeDefined();
    if (!first) return;
    expect(source.slice(first.sourceSpan.start, first.sourceSpan.end)).toBe(
      "\\begin{frame}\n  \\titlepage\n\\end{frame}",
    );
  });
});

describe("renderDeck preview diagnostics", () => {
  it("reports TeX color names outside the supported preview map without changing the CSS fallback", () => {
    const source = String.raw`\begin{document}
\begin{frame}[label=colors]{Colors}\textcolor{red}{supported} \textcolor{ProjectInk}{custom}\end{frame}
\end{document}`;
    const customColor = String.raw`\textcolor{ProjectInk}{custom}`;
    const { deck, diagnostics } = renderEditingPreview(source);

    expect(diagnostics).toEqual([
      expect.objectContaining({
        code: "P004",
        severity: "info",
        frame: { number: 1, label: "colors" },
        span: {
          start: source.indexOf(customColor),
          end: source.indexOf(customColor) + customColor.length,
        },
      }),
    ]);
    expect(deck.frames[0]?.html).toContain("color:#e74c3c");
    expect(deck.frames[0]?.html).toContain("color:ProjectInk");
  });

  it("keeps the standard preview palette when TeX redefines a basic color name", () => {
    const source = String.raw`\documentclass{beamer}
%% preamble-extra:begin
\definecolor{red}{HTML}{123456}
%% preamble-extra:end
\begin{document}\begin{frame}\textcolor{red}{redefined}\end{frame}\end{document}`;
    const { deck, diagnostics } = renderEditingPreview(source);

    expect(diagnostics).toEqual([]);
    expect(deck.frames[0]?.html).toContain("color:#e74c3c");
  });

  it("does not treat Object prototype names as supported colors", () => {
    const source = String.raw`\begin{document}\begin{frame}\textcolor{constructor}{x}\end{frame}\end{document}`;
    const { deck, diagnostics } = renderEditingPreview(source);

    expect(diagnostics).toEqual([expect.objectContaining({ code: "P004" })]);
    expect(deck.frames[0]?.html).toContain("color:constructor");
  });

  it("only diagnoses the final deckfooter declaration", () => {
    const activeColor = String.raw`\textcolor{ProjectInk}{active}`;
    const activeFooter = String.raw`\deckfooter{${activeColor}}`;
    const source = String.raw`\documentclass{beamer}
%% style:begin
\deckfooter{\textcolor{ProjectInk}{overridden}}
${activeFooter}
%% style:end
\begin{document}\begin{frame}[label=clean]{Clean}body\end{frame}\end{document}`;
    const { deck, diagnostics } = renderEditingPreview(source);

    expect(diagnostics).toEqual([
      expect.objectContaining({
        code: "P004",
        frame: null,
        span: {
          start: source.indexOf(activeColor),
          end: source.indexOf(activeColor) + activeColor.length,
        },
      }),
    ]);
    expect(deck.frames[0]?.html).toContain("active");
    expect(deck.frames[0]?.html).not.toContain("overridden");
  });

  it("reports KaTeX red error output as an informational diagnostic with the math span", () => {
    const source = String.raw`\begin{document}\begin{frame}{Math}$\TeXOnlyCommand{x}$\end{frame}\end{document}`;
    const rendered = renderDeck(parseDeck(source));
    const diagnostic = rendered.diagnostics?.find((entry) => entry.code === "P001");

    expect(diagnostic).toMatchObject({ severity: "info", frame: { number: 1, label: null } });
    expect(source.slice(diagnostic?.span.start, diagnostic?.span.end)).toContain("TeXOnlyCommand");
  });

  it("reports math blocked by KaTeX trust without changing the HTML or treating authored red as an error", () => {
    const link = String.raw`$\href{https://example.com}{x}$`;
    const source = String.raw`\begin{document}
\begin{frame}[label=link]{Link}${link}\end{frame}
\begin{frame}[label=color]{Color}$\textcolor{#cc0000}{x}$ and $\texttt{color:var(--beamer-editor-katex-error);}$\end{frame}
\end{document}`;
    const { deck, diagnostics } = renderEditingPreview(source);

    expect(diagnostics).toEqual([
      expect.objectContaining({
        code: "P001",
        severity: "info",
        frame: { number: 1, label: "link" },
        span: { start: source.indexOf(link), end: source.indexOf(link) + link.length },
      }),
    ]);
    expect(deck.frames[0]?.html).toContain("color:#cc0000;");
    expect(deck.frames[0]?.html).not.toMatch(/href=|beamer-editor-katex-error/);
    expect(deck.frames[1]?.html).toContain("color:#cc0000;");
    expect(deck.frames[1]?.html).toContain("color:var(--beamer-editor-katex-error);");
  });

  it("reports wrapped and canvas raw LaTeX exactly once per placeholder", () => {
    const tikz = String.raw`\begin{tikzpicture}\draw (0,0) -- (1,1);\end{tikzpicture}`;
    const wrapped = String.raw`\resizebox{0.5\textwidth}{!}{${tikz}}`;
    const figure = String.raw`\begin{deckfigure}[x=0.1,y=0.2,w=0.3]${tikz}\end{deckfigure}`;
    const source = String.raw`\begin{document}
\begin{frame}[label=wrapped]{Wrapped}${wrapped}\end{frame}
\begin{frame}[label=canvas]{Canvas}\begin{deckcanvas}${tikz}${figure}\end{deckcanvas}\end{frame}
\end{document}`;
    const { deck, diagnostics } = renderEditingPreview(source);

    expect(
      diagnostics.map(({ code, severity, frame, span }) => [
        code,
        severity,
        frame?.label,
        source.slice(span.start, span.end),
      ]),
    ).toEqual([
      ["P003", "info", "wrapped", wrapped],
      ["P003", "info", "canvas", tikz],
      ["P003", "info", "canvas", figure],
    ]);
    expect(deck.frames[0]?.html).toContain('class="raw-block placeholder"');
    expect(deck.frames[1]?.html).toContain('class="canvas-item raw-block placeholder"');
    expect(deck.frames[1]?.html).toContain('class="canvas-item canvas-figure placeholder"');
  });

  it("does not require document context for commands that occur only in TeX comments", () => {
    const source = String.raw`\begin{document}\begin{frame}
\begin{tikzpicture}% \label{fig:sample}
\draw (0,0) -- (1,1);\end{tikzpicture}
\end{frame}\end{document}`;
    const { deck } = renderEditingPreview(source);
    expect(deck.frames[0]?.html).toContain("data-raw-key");
    expect(deck.frames[0]?.html).not.toContain("data-raw-context");
    const escaped = source.replace(
      String.raw`% \label{fig:sample}`,
      String.raw`\node {100\%}; \label{fig:sample}`,
    );
    expect(renderEditingPreview(escaped).deck.frames[0]?.html).toContain("data-raw-context");
  });

  it("records a failed frame and keeps rendering later frames", () => {
    const source = String.raw`\begin{document}\begin{frame}{One}A\end{frame}\begin{frame}{Two}B\end{frame}\end{document}`;
    const doc = parseDeck(source);
    const first = framesOf(doc)[0];
    if (first?.type !== "frame") throw new Error("expected frame");
    Object.defineProperty(first, "body", {
      get: () => {
        throw new Error("forced renderer failure");
      },
    });
    const rendered = renderDeck(doc, undefined, { recoverFrameErrors: true });

    expect(rendered.frames).toHaveLength(2);
    expect(rendered.frames[1]?.html).toContain("B");
    expect(rendered.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "P002",
          severity: "error",
          frame: { number: 1, label: null },
        }),
      ]),
    );
  });

  it("maps diagnostics from an expanded macro and reuses image validation", () => {
    const source = String.raw`%% macros:begin
\newcommand{\mathmacro}{\TeXOnlyCommand{x}}
\newcommand{\imagemacro}{\includegraphics{missing.png}}
%% macros:end
\begin{document}\begin{frame}[label=one]{$\mathmacro$}\imagemacro\end{frame}\end{document}`;
    const result = renderEditingPreview(source, () => ({ fileExists: () => false }));

    expect(result.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "P001", frame: { number: 1, label: "one" } }),
        expect.objectContaining({ code: "L004", frame: { number: 1, label: "one" } }),
      ]),
    );
    const math = result.diagnostics.find((diagnostic) => diagnostic.code === "P001");
    expect(source.slice(math?.span.start, math?.span.end)).toContain("mathmacro");
  });
});

describe("frameTitleText", () => {
  it("renderDeck と同じ数式・raw・連番フォールバックを使う", () => {
    const frames = framesOf(
      parseDeck(String.raw`\begin{frame}{Third$x$}\end{frame}
\begin{frame}\end{frame}`),
    );
    const [third, untitled] = frames;
    if (!third || !untitled) throw new Error("expected two frames");
    expect(frameTitleText(third, 3)).toBe("Third$x$");
    expect(frameTitleText(untitled, 4)).toBe("frame 4");
  });
});

describe("renderDeck: canvas.slide.tex", () => {
  const deck = renderDeck(parseDeck(fixture("canvas.slide.tex")));

  it("キャンバスが絶対配置で描画される", () => {
    const results = deck.frames[1];
    expect(results?.html).toContain('class="canvas"');
    expect(results?.html).toContain("left:5.00%");
    expect(results?.html).toContain("top:10.00%");
    expect(results?.html).toContain("width:42.00%");
  });

  it("文字サイズ enum が pt に変換される", () => {
    const sizes = deck.frames[2];
    expect(sizes?.html).toContain("font-size:14.4pt"); // Large
    expect(sizes?.html).toContain("font-size:9pt"); // footnotesize
  });

  it("許可外サイズは normal の安全なフォールバックで描画される", () => {
    const source = fixture("canvas.slide.tex").replace("size=normal", "size=huge");
    const rendered = renderDeck(parseDeck(source));

    expect(rendered.frames[1]?.html).toContain("font-size:11pt");
    expect(rendered.frames[1]?.html).not.toContain("font-size:undefinedpt");
    expect(rendered.frames[1]?.canvasElements?.[0]).toMatchObject({
      fontSize: "normal",
      invalidFontSize: "huge",
    });
  });

  it("PDF 画像はプレースホルダになる", () => {
    expect(deck.frames[1]?.html).toContain("image-placeholder");
  });

  it("decktext と deckimage が frame 内で一意の drag descriptor と data 属性を持つ", () => {
    const frame = deck.frames[1];
    const elements = frame?.canvasElements ?? [];
    expect(elements.map((element) => [element.id, element.kind])).toEqual([
      ["canvas-text-0", "text"],
      ["canvas-image-0", "image"],
    ]);
    expect(frame?.html).toContain(
      'data-canvas-element-id="canvas-text-0" data-canvas-element-kind="text"',
    );
    expect(frame?.html).toContain('data-canvas-element-id="canvas-image-0"');
    // sourceSpan は options の `[...]` 範囲(x/y 置換の対象)。
    const text = elements[0];
    expect(text?.position).toEqual({ x: 0.05, y: 0.1, width: 0.42 });
    expect(text?.sourceSpan.end).toBeGreaterThan(text?.sourceSpan.start ?? 0);
  });
});

describe("renderDeck: 自由配置候補の識別属性", () => {
  const source = `\\documentclass[aspectratio=169]{beamer}
\\begin{document}
\\begin{frame}{T}
  top paragraph
  \\begin{block}{B}
    inside block
  \\end{block}
  \\begin{itemize}
    \\item item text
  \\end{itemize}
  \\includegraphics[width=0.4\\textwidth]{a.png}
  \\begin{deckcanvas}
    \\begin{decktext}[x=0,y=0,w=1]canvas paragraph\\end{decktext}
  \\end{deckcanvas}
\\end{frame}
\\end{document}
`;
  const html = renderDeck(parseDeck(source)).frames[0]?.html ?? "";

  it("段落・リスト・画像に span 付きの data-flow-block を付け、入れ子でも付く", () => {
    expect(html).toContain(
      `<p data-flow-block="paragraph" data-source-start="${source.indexOf("top paragraph")}"`,
    );
    expect(html).toContain(
      `<p data-flow-block="paragraph" data-source-start="${source.indexOf("inside block")}"`,
    );
    expect(html).toContain(
      `<ul data-flow-block="list" data-source-start="${source.indexOf("\\begin{itemize}")}"`,
    );
    expect(html).toContain(
      `<img data-flow-block="image" data-source-start="${source.indexOf("\\includegraphics")}"`,
    );
  });

  it("候補にできない要素にも属性を付け、理由を data-detach-blocked に載せる", () => {
    expect(html).toMatch(
      new RegExp(
        `data-flow-block="blockEnv" data-source-start="${source.indexOf("\\begin{block}")}" data-source-end="\\d+" data-detach-blocked="unsupported-kind"`,
      ),
    );
    expect(html.match(/data-detach-blocked=/g)).toHaveLength(1);
  });

  it("リスト項目直下の段落と deckcanvas の中身には付けない", () => {
    expect(html).toContain("<span>item text");
    expect(html).not.toContain(`data-source-start="${source.indexOf("item text")}"`);
    expect(html).not.toContain(`data-source-start="${source.indexOf("canvas paragraph")}"`);
    expect(html.match(/data-flow-block=/g)).toHaveLength(5);
  });

  it("表示条件が変わる要素は overlay を理由に候補外にし、center の中は候補にする", () => {
    const src = `\\documentclass[aspectratio=169]{beamer}
\\begin{document}
\\begin{frame}{T}
  first
  \\begin{block}<2->{B}
    delayed
  \\end{block}
  \\begin{center}
    centered
  \\end{center}
  \\begin{itemize}
    \\item \\pause \\includegraphics[width=0.4\\textwidth]{only.png}
  \\end{itemize}
  second
\\end{frame}
\\end{document}
`;
    const rendered = renderDeck(parseDeck(src)).frames[0]?.html ?? "";
    const attrs = (text: string, blocked?: string) =>
      new RegExp(
        `data-flow-block="[a-zA-Z]+" data-source-start="${src.indexOf(text)}" data-source-end="\\d+"${
          blocked ? ` data-detach-blocked="${blocked}"` : ">"
        }`,
      );
    expect(rendered).toMatch(attrs("first", "overlay"));
    expect(rendered).toMatch(attrs("delayed", "overlay"));
    expect(rendered).toMatch(attrs("\\includegraphics[width=0.4\\textwidth]{only.png}", "overlay"));
    // center の中も \pause の前なので overlay を理由に候補外。pause が無ければ候補になる。
    expect(rendered).toMatch(attrs("centered", "overlay"));
    const centerOnly = renderDeck(
      parseDeck(src.replace("\\item \\pause \\includegraphics", "\\item \\includegraphics")),
    ).frames[0]?.html;
    expect(centerOnly).toMatch(
      /<p data-flow-block="paragraph" data-source-start="\d+" data-source-end="\d+">centered /,
    );
    // second は移動先(フレーム末尾 = 全 pause の後)と表示条件が一致する。
    expect(rendered).toMatch(
      new RegExp(
        `<p data-flow-block="paragraph" data-source-start="${src.indexOf("second")}" data-source-end="\\d+" data-min="2">`,
      ),
    );
  });

  it("項目の唯一の内容の画像も候補にし、画像を含むリストは種類として候補外にする", () => {
    const list = `\\documentclass[aspectratio=169]{beamer}
\\begin{document}
\\begin{frame}{T}
  \\begin{itemize}
    \\item \\includegraphics[width=0.4\\textwidth]{only.png}
    \\item text \\includegraphics[width=0.4\\textwidth]{with-text.png}
  \\end{itemize}
\\end{frame}
\\end{document}
`;
    const rendered = renderDeck(parseDeck(list)).frames[0]?.html ?? "";
    expect(rendered.match(/<img data-flow-block="image"/g)).toHaveLength(2);
    expect(rendered).not.toMatch(/<img data-flow-block="image"[^>]*data-detach-blocked/);
    // 画像を含む itemize は decktext に置けないので候補外(理由付き)。
    expect(rendered).toMatch(
      /<ul data-flow-block="list"[^>]*data-detach-blocked="unsupported-kind"/,
    );
  });
});

describe("renderDeck: プレースホルダ(#93)", () => {
  const src = (body: string) => `\\documentclass[aspectratio=169]{beamer}
\\begin{document}
\\begin{frame}{T}
${body}
\\end{frame}
\\end{document}
`;
  const html = (body: string) => renderDeck(parseDeck(src(body))).frames[0]?.html ?? "";
  // \\textheight を行幅に対する比にした値(本文領域 236.97pt / 398.34pt)。高さは aspect-ratio に畳む。
  const TEXTHEIGHT_IN_LINEWIDTH = 236.97 / 398.34;
  const aspect = (width: number, heightInLinewidth: number) =>
    (width / heightInLinewidth).toFixed(3);

  it("生ブロックは中身を描かず、環境名だけの箱にする(既定は本文幅 6 割・4:3)", () => {
    const out = html("\\begin{tikzpicture}\n\\draw (0,0) -- (1,1);\n\\end{tikzpicture}");
    expect(out).toContain('<div class="raw-block placeholder"');
    expect(out).toContain('<span class="placeholder-label">tikzpicture</span>');
    expect(out).toContain("width:60.0%;aspect-ratio:4 / 3");
    expect(out).not.toContain("<pre>");
    // 原文はホバーで見られるよう title に残す。
    expect(out).toContain('title="\\begin{tikzpicture}');
  });

  it("外枠の \\resizebox の指定は箱の大きさに使い、高さは幅との比(aspect-ratio)で出す", () => {
    expect(
      html("\\resizebox{0.8\\textwidth}{!}{\\begin{tikzpicture}\\end{tikzpicture}}"),
    ).toContain("width:80.0%;aspect-ratio:4 / 3");
    // 高さだけの指定は既定幅との比。pt の絶対値にしない(段組みの中で溢れる)。
    expect(
      html("\\resizebox{!}{0.5\\textheight}{\\begin{tikzpicture}\\end{tikzpicture}}"),
    ).toContain(`width:60.0%;aspect-ratio:${aspect(0.6, 0.5 * TEXTHEIGHT_IN_LINEWIDTH)}`);
    expect(
      html("\\resizebox{!}{0.5\\textheight}{\\begin{tikzpicture}\\end{tikzpicture}}"),
    ).not.toMatch(/height:\d/);
    // 幅 0 の指定でも不可視にならない。
    expect(html("\\resizebox{0\\textwidth}{!}{\\begin{tikzpicture}\\end{tikzpicture}}")).toContain(
      "width:5.0%",
    );
  });

  it("環境の中身の width= / height=(\\node の text width や minimum height)は箱の大きさに使わない", () => {
    expect(
      html("\\begin{tikzpicture}\n\\node[text width=0.2\\textwidth] {x};\n\\end{tikzpicture}"),
    ).toContain("width:60.0%;aspect-ratio:4 / 3");
    expect(
      html("\\begin{tikzpicture}\n\\node[minimum height=0.9\\textheight] {x};\n\\end{tikzpicture}"),
    ).toContain("width:60.0%;aspect-ratio:4 / 3");
    expect(
      html("\\begin{figure}\n\\includegraphics[width=\\textwidth]{a.png}\n\\end{figure}"),
    ).toContain("width:60.0%;aspect-ratio:4 / 3");
  });

  it("図を包む命令 + 描画系の環境だけの段落は箱にし、本文を持つ生インラインは従来どおり残す", () => {
    const out = html(
      "\\resizebox{0.8\\textwidth}{!}{%\n\\begin{tikzpicture}\n\\draw (0,0) -- (1,1);\n\\end{tikzpicture}}",
    );
    expect(out).toContain('<div class="raw-block placeholder"');
    expect(out).toContain('<span class="placeholder-label">tikzpicture</span>');
    expect(out).toContain("width:80.0%");
    expect(out).not.toContain("raw-inline");
    // 本文のある段落は潰さない(小さい環境を含む文、表を包んだもの、命令だけの短い生インライン)。
    for (const body of [
      "\\myemph{text with \\begin{small}stuff\\end{small} inside}",
      "\\scalebox{0.8}{\\begin{tabular}{ll}a&b\\\\\\end{tabular}}",
      "before \\textsc{Small} after",
    ]) {
      const rendered = html(body);
      expect(rendered, body).toContain("raw-inline");
      expect(rendered, body).not.toContain("placeholder");
    }
  });

  it("生ブロックの箱には部分コンパイル用の data-raw-key を付け、deck.rawBlocks に同じ key で一覧する(#81)", () => {
    const tikz = "\\begin{tikzpicture}\n\\draw (0,0) -- (1,1);\n\\end{tikzpicture}";
    const source = `\\documentclass[aspectratio=169]{beamer}
%% preamble-extra:begin
\\usepackage{tikz}
%% preamble-extra:end
\\begin{document}
\\begin{frame}{T}
${tikz}
\\resizebox{0.5\\textwidth}{!}{${tikz}}
\\end{frame}
\\end{document}
`;
    const deck = renderDeck(parseDeck(source));
    const out = deck.frames[0]?.html ?? "";
    const keys = [...out.matchAll(/data-raw-key="([0-9a-f]{16})"/g)].map((m) => m[1]);
    expect(keys).toHaveLength(2);
    // key は包む命令まで含めた原文から作る(\\resizebox の有無で出力が違う)ので、2 つは別。
    expect(keys[0]).not.toBe(keys[1]);
    expect(deck.rawBlocks?.map((block) => block.key)).toEqual(keys);
    expect(deck.rawBlocks?.[0]).toEqual({
      key: keys[0],
      tex: tikz,
      environment: "tikzpicture",
      mode: "figure",
    });
    expect(deck.rawBlocks?.[1]?.tex).toBe(`\\resizebox{0.5\\textwidth}{!}{${tikz}}`);
    expect(deck.rawBlocks?.[1]?.environment).toBe("tikzpicture");
    expect(deck.fragmentPreamble).toBe("\\usepackage{tikz}");
    // 幅を明示した wrapper は PDF の自然幅で置き換えない。一方、幅なしの図だけが自然幅対象。
    const boxes = [...out.matchAll(/<div class="raw-block placeholder"[^>]*>/g)].map((m) => m[0]);
    expect(boxes[0]).toContain('data-raw-natural-width="true"');
    expect(boxes[0]).toContain('data-raw-body-width-pt="398.340"');
    expect(boxes[1]).toContain("width:50.0%");
    expect(boxes[1]).not.toContain("data-raw-natural-width");
    // 同じ生ブロックが 2 回出ても一覧は 1 つ(キャッシュを共有する)。
    const twice = renderDeck(
      parseDeck(source.replace(`\\resizebox{0.5\\textwidth}{!}{${tikz}}`, tikz)),
    );
    expect(twice.rawBlocks).toHaveLength(1);
    expect((twice.frames[0]?.html.match(/data-raw-key=/g) ?? []).length).toBe(2);
    // 前置き(マクロ定義)が変わると key も変わる。
    const withMacro = renderDeck(
      parseDeck(
        source.replace(
          "%% preamble-extra:begin",
          "%% macros:begin\n\\newcommand{\\foo}{x}\n%% macros:end\n%% preamble-extra:begin",
        ),
      ),
    );
    expect(withMacro.rawBlocks?.[0]?.key).not.toBe(keys[0]);
    // PDF 画像の箱はコンパイル対象ではないので key を持たない。
    const pdf = renderDeck(
      parseDeck(
        "\\documentclass[aspectratio=169]{beamer}\n\\begin{document}\n\\begin{frame}{T}\n\\includegraphics[width=0.4\\textwidth]{a.pdf}\n\\end{frame}\n\\end{document}\n",
      ),
    );
    expect(pdf.frames[0]?.html).toContain("image-placeholder");
    expect(pdf.frames[0]?.html).not.toContain("data-raw-key");
    expect(pdf.rawBlocks).toEqual([]);
  });

  it("deckfigure は位置付きの箱にし、中身を部分コンパイルの一覧に載せ、figure の drag descriptor を持つ(#191)", () => {
    const tikz = "\\begin{tikzpicture}\n\\draw (0,0) -- (1,1);\n\\end{tikzpicture}";
    const source = `\\documentclass[aspectratio=169]{beamer}
\\begin{document}
\\begin{frame}[label=fig]{T}
\\begin{deckcanvas}
\\begin{deckfigure}[x=0.100,y=0.200,w=0.300]
${tikz}
\\end{deckfigure}
\\end{deckcanvas}
\\end{frame}
\\end{document}
`;
    const deck = renderDeck(parseDeck(source));
    const frame = deck.frames[0];
    const html = frame?.html ?? "";
    const key = /data-raw-key="([0-9a-f]{16})"/.exec(html)?.[1];
    expect(deck.rawBlocks).toEqual([
      { key, tex: tikz, environment: "tikzpicture", mode: "figure" },
    ]);
    expect(html).toContain(
      'class="canvas-item canvas-figure placeholder" data-canvas-element-id="canvas-figure-0" data-canvas-element-kind="figure"',
    );
    expect(html).toContain("left:10.00%;top:20.00%;width:30.00%");
    expect(frame?.canvasElements).toEqual([
      {
        id: "canvas-figure-0",
        kind: "figure",
        position: { x: 0.1, y: 0.2, width: 0.3 },
        sourceSpan: {
          start: source.indexOf("[x=0.100"),
          end: source.indexOf("\n", source.indexOf("[x=0.100")),
        },
      },
    ]);
  });

  it("\\item の中の図(命令で包んだ環境だけの段落)も、ブロックの段落と同じ判定で箱にする", () => {
    const out = html(
      "\\begin{itemize}\n\\item \\resizebox{0.5\\textwidth}{!}{\\begin{tikzpicture}\\draw (0,0);\\end{tikzpicture}}\n\\item text \\myemph{x}\n\\end{itemize}",
    );
    expect(out).toContain('<li><div class="raw-block placeholder"');
    expect(out).toContain("width:50.0%;aspect-ratio:4 / 3");
    expect(out).not.toMatch(/raw-inline[^<]*\\resizebox/);
    // 本文のある項目の生インラインは従来どおり原文のまま。
    expect(out).toContain(
      '<span class="raw-inline" title="サブセット外(生ブロック)">\\myemph{x}</span>',
    );
  });

  it("高さの単位ごとに基準を分ける: 行幅系はそのまま比、\\textheight / \\paperheight は固定長として段の幅で割る", () => {
    const tikz = "{\\begin{tikzpicture}\\end{tikzpicture}}";
    const { bodyAreaPt: body, slideHeightPt } = DEFAULT_THEME.metrics;
    // 行幅系の高さは、幅と同じく親基準の比になる(4:3 に落ちない)。
    expect(html(`\\resizebox{!}{0.5\\linewidth}${tikz}`)).toContain(
      `width:60.0%;aspect-ratio:${aspect(0.6, 0.5)}`,
    );
    // \paperheight と \textheight は別の基準。
    const textheight = html(`\\resizebox{!}{0.5\\textheight}${tikz}`);
    const paperheight = html(`\\resizebox{!}{0.5\\paperheight}${tikz}`);
    expect(textheight).toContain(`aspect-ratio:${aspect(0.6, (0.5 * body.height) / body.width)}`);
    expect(paperheight).toContain(
      `aspect-ratio:${aspect(0.6, (0.5 * slideHeightPt) / body.width)}`,
    );
    expect(paperheight).not.toContain(
      `aspect-ratio:${aspect(0.6, (0.5 * body.height) / body.width)}`,
    );
    // 0.3\textwidth の段の中: 固定長は段の幅に比例して縮まず(段の幅で割った比)、行幅系は段に追従する。
    const column = (inner: string) =>
      `\\begin{columns}\n\\begin{column}{0.3\\textwidth}\n${inner}\n\\end{column}\n\\end{columns}`;
    expect(html(column(`\\resizebox{!}{0.5\\textheight}${tikz}`))).toContain(
      `aspect-ratio:${aspect(0.6, (0.5 * body.height) / body.width / 0.3)}`,
    );
    expect(html(column(`\\resizebox{!}{0.5\\paperheight}${tikz}`))).toContain(
      `aspect-ratio:${aspect(0.6, (0.5 * slideHeightPt) / body.width / 0.3)}`,
    );
    expect(html(column(`\\resizebox{!}{0.5\\linewidth}${tikz}`))).toContain(
      `aspect-ratio:${aspect(0.6, 0.5)}`,
    );
    // 段を出たら元の行幅に戻る。
    expect(
      html(
        `${column(`\\resizebox{!}{0.5\\textheight}${tikz}`)}\n\n\\resizebox{!}{0.5\\textheight}${tikz}`,
      ),
    ).toContain(`aspect-ratio:${aspect(0.6, (0.5 * body.height) / body.width)}`);
  });

  it("PDF 画像はファイル名だけの箱にし、幅は %、高さは幅との比で出す(段組みでも溢れない)", () => {
    const out = html("\\includegraphics[width=0.4\\textwidth]{figs/plot.pdf}");
    expect(out).toContain('<div class="image-placeholder placeholder"');
    expect(out).toContain('<span class="placeholder-label">plot.pdf</span>');
    expect(out).toContain("width:40.0%;aspect-ratio:4 / 3");
    // height=0.5\\linewidth は既定幅 0.6 との比 1.2 になり、段の幅に追従する。
    const inColumn = html(
      "\\begin{columns}\n\\begin{column}{0.3\\textwidth}\n\\includegraphics[height=0.5\\linewidth]{f.pdf}\n\\end{column}\n\\end{columns}",
    );
    expect(inColumn).toContain(`width:60.0%;aspect-ratio:${aspect(0.6, 0.5)}`);
    expect(inColumn).not.toMatch(/height:\d/);
  });
});

describe("renderDeck: kitchen-sink.slide.tex", () => {
  const deck = renderDeck(parseDeck(fixture("kitchen-sink.slide.tex")));

  it("生ブロックはプレースホルダで描画される", () => {
    const tikz = deck.frames[2];
    expect(tikz?.html).toContain("raw-block");
    expect(tikz?.html).toContain("tikzpicture");
  });

  it("生フレームも一覧に出る", () => {
    const raw = deck.frames.find((f) => f.isRaw);
    expect(raw).toBeDefined();
    expect(raw?.html).toContain("解釈不能フレーム");
  });
});

describe("renderDeck: テンプレート由来の土台スタイル", () => {
  const baseStyle = {
    colors: { structure: "123456" as const, background: "FAFAFA" as const },
    fonts: { main: "Corp Sans" },
    logo: {
      path: "templates/corporate/assets/logo.png",
      placement: { kind: "corner" as const, width: { unit: "paperwidth" as const, value: 0.1 } },
    },
    background: { path: "templates/corporate/assets/background.png" },
    footer: "ACME <Confidential>",
  };

  it("土台の色・フォント・背景・右下ロゴ・フッターがデッキに効く", () => {
    const deck = renderDeck(parseDeck(fixture("basic.slide.tex")), undefined, { baseStyle });
    expect(deck.css).toContain("--deck-structure: #123456;");
    expect(deck.css).toContain("--deck-background: #FAFAFA;");
    expect(deck.css).toContain('--deck-font-main: "Corp Sans",');
    const html = deck.frames[1]?.html ?? "";
    expect(html).toContain(
      '<img class="deck-background" src="templates/corporate/assets/background.png">',
    );
    expect(html).toContain(
      '<img class="deck-logo" src="templates/corporate/assets/logo.png" style="right:2%;bottom:3%;width:10.00%">',
    );
    expect(html).toContain("<span>ACME &lt;Confidential&gt;</span>");
  });

  it("デッキの %% style 領域は土台を上書きし、\\decklogo は本文領域座標で置く", () => {
    const deck = renderDeck(parseDeck(fixture("styled.slide.tex")), undefined, { baseStyle });
    expect(deck.css).toContain("--deck-structure: #0F62FE;");
    expect(deck.css).not.toContain("#123456");
    expect(deck.css).toContain("--deck-background: #FAFAFA;");
    const html = deck.frames[1]?.html ?? "";
    expect(html).toMatch(/<img class="deck-logo" src="assets\/logo.png" style="left:/);
    expect(html).not.toContain("right:2%");
    // フッターは %% style の \\deckfooter が勝つ。
    expect(html).toContain("ACME Corp.");
    expect(html).not.toContain("Confidential&gt;");
  });

  it("PDF の背景は <img> にできないので出さず、pt 幅のロゴはスライド幅の % に変える", () => {
    const deck = renderDeck(parseDeck(fixture("basic.slide.tex")), undefined, {
      baseStyle: {
        colors: {},
        fonts: {},
        background: { path: "bg.pdf" },
        logo: {
          path: "logo.png",
          placement: { kind: "corner", width: { unit: "pt", value: 45.524 } },
        },
      },
    });
    const html = deck.frames[0]?.html ?? "";
    expect(html).not.toContain("deck-background");
    expect(html).toContain("width:10.00%");
  });
});

describe("renderDeck: ブロックの配色と形(土台スタイルの blocks)", () => {
  const doc = parseDeck(fixture("basic.slide.tex"));
  const blocksHtml = (html: string) => html.match(/<div class="beamer-block[^"]*"/g) ?? [];

  it("blocks が無ければ HTML も CSS も土台なしと同じ", () => {
    const plain = renderDeck(doc);
    const withBase = renderDeck(doc, undefined, { baseStyle: { colors: {}, fonts: {} } });
    expect(withBase.css).toBe(plain.css);
    expect(withBase.frames.map((f) => f.html)).toEqual(plain.frames.map((f) => f.html));
    expect(plain.css).not.toContain("--deck-block");
    expect(plain.frames.map((f) => f.html).join("")).not.toMatch(/block-(title|body)-filled/);
  });

  it("書かれた色だけを CSS 変数にし、bg のある部位に帯・箱、角丸・影のクラスを付ける", () => {
    const deck = renderDeck(doc, undefined, {
      baseStyle: {
        colors: {},
        fonts: {},
        blocks: {
          colors: {
            normal: { titleFg: "FFFFFF", titleBg: "0000BF", bodyBg: "F0F0FF" },
            alerted: { bodyFg: "000000", bodyBg: "FFF0F0" },
            example: { titleFg: "123456" },
          },
          shape: { rounded: true, shadow: true },
        },
      },
    });
    expect(deck.css).toContain("--deck-block-title-fg: #FFFFFF;");
    expect(deck.css).toContain("--deck-block-title-bg: #0000BF;");
    expect(deck.css).toContain("--deck-block-body-bg: #F0F0FF;");
    expect(deck.css).toContain("--deck-block-alerted-body-fg: #000000;");
    expect(deck.css).toContain("--deck-block-alerted-body-bg: #FFF0F0;");
    expect(deck.css).toContain("--deck-block-example-title-fg: #123456;");
    // alerted / example は block title / block body を継がない(Beamer 既定)。
    expect(deck.css).not.toContain("--deck-block-alerted-title-bg");
    expect(deck.css).not.toContain("--deck-block-example-body-bg");
    expect(blocksHtml(deck.frames.map((f) => f.html).join(""))).toEqual([
      '<div class="beamer-block block-title-filled block-body-filled block-rounded block-shadow"',
      '<div class="beamer-block alert block-body-filled block-rounded block-shadow"',
      // 帯も箱も無い種類には角丸・影も付けない。
      '<div class="beamer-block example"',
    ]);
  });

  it("角形(既定)なら帯・箱だけ、形だけの指定ではクラスを付けない", () => {
    const square = renderDeck(doc, undefined, {
      baseStyle: { colors: {}, fonts: {}, blocks: { colors: { normal: { titleBg: "0000BF" } } } },
    });
    expect(blocksHtml(square.frames.map((f) => f.html).join(""))[0]).toBe(
      '<div class="beamer-block block-title-filled"',
    );
    const shapeOnly = renderDeck(doc, undefined, {
      baseStyle: {
        colors: {},
        fonts: {},
        blocks: { colors: {}, shape: { rounded: true, shadow: true } },
      },
    });
    expect(shapeOnly.frames.map((f) => f.html)).toEqual(renderDeck(doc).frames.map((f) => f.html));
    expect(shapeOnly.css).toBe(renderDeck(doc).css);
  });

  it("解釈不能な背景色と一緒の白い fg は HTML/CSS へ出さず、既定表示を使う", () => {
    const source = String.raw`\documentclass{beamer}
\begin{document}
\begin{frame}{A}\begin{block}{Readable}text\end{block}\end{frame}
\end{document}`;
    for (const background of ["structure.fg!75!black", "cmykbg", "NavyBlue"]) {
      const definition = background === "cmykbg" ? "\\definecolor{cmykbg}{cmyk}{0,1,1,0}\n" : "";
      const baseStyle = extractPreviewStyle(
        `${definition}\\setbeamercolor{block title}{use=structure,fg=white,bg=${background}}`,
      );
      const deck = renderDeck(parseDeck(source), undefined, { baseStyle });
      expect(deck.css, background).not.toContain("--deck-block-title");
      expect(deck.frames[0]?.html, background).not.toContain("block-title-filled");
    }
  });

  it("抽出元をまたぐ未対応 bg は後の fg だけの指定でも帯・箱を表示しない", () => {
    const baseStyle = mergePreviewStyles(
      extractPreviewStyle(String.raw`\setbeamercolor{block title}{fg=red,bg=blue}
\setbeamercolor{block body alerted}{fg=red,bg=blue}`),
      extractPreviewStyle(String.raw`\setbeamercolor{block title}{bg=NavyBlue}
\setbeamercolor{block body alerted}{bg=NavyBlue}`),
      extractPreviewStyle(String.raw`\setbeamercolor{block title}{fg=white}
\setbeamercolor{block body alerted}{fg=white}`),
    );
    const deck = renderDeck(doc, undefined, { baseStyle });
    expect(deck.css).not.toContain("--deck-block-title");
    expect(deck.css).not.toContain("--deck-block-alerted-body");
    expect(blocksHtml(deck.frames.map((f) => f.html).join(""))).toEqual([
      '<div class="beamer-block"',
      '<div class="beamer-block alert"',
      '<div class="beamer-block example"',
    ]);
  });

  it("解釈不能な fg は同じ部位の背景とのコントラストが高い黒または白で近似する", () => {
    const deck = renderDeck(doc, undefined, {
      baseStyle: {
        colors: {},
        fonts: {},
        blocks: {
          colors: {
            normal: { titleFg: false, titleBg: "3333B3", bodyFg: false, bodyBg: "FFFF00" },
            alerted: { titleFg: false, titleBg: "FFFF00" },
            example: { bodyFg: false, bodyBg: "3333B3" },
          },
        },
      },
    });
    expect(deck.css).toContain("--deck-block-title-fg: #FFFFFF;");
    expect(deck.css).toContain("--deck-block-body-fg: #000000;");
    expect(deck.css).toContain("--deck-block-alerted-title-fg: #000000;");
    expect(deck.css).toContain("--deck-block-example-body-fg: #FFFFFF;");
  });

  it("解釈不能・空・未指定の fg は背景がなければ既定色を保ち、未対応 bg は fg を隠す", () => {
    const deck = renderDeck(doc, undefined, {
      baseStyle: {
        colors: {},
        fonts: {},
        blocks: {
          colors: {
            normal: { titleFg: false, bodyFg: null, bodyBg: "FFFF00" },
            alerted: { titleFg: false, titleBg: null },
            example: { titleFg: "FFFFFF", titleBg: false },
          },
        },
      },
    });
    expect(deck.css).not.toContain("--deck-block-title-fg");
    expect(deck.css).not.toContain("--deck-block-body-fg");
    expect(deck.css).not.toContain("--deck-block-alerted-title-fg");
    expect(deck.css).not.toContain("--deck-block-example-title-fg");
  });

  it("* 付き title は未対応 bg でも通常本文色への親フォールバックを保つ", () => {
    const deck = renderDeck(doc, undefined, {
      baseStyle: {
        colors: {},
        fonts: {},
        blocks: {
          colors: { normal: { titleFg: false, titleBg: false, titleParentCleared: true } },
        },
      },
    });
    expect(deck.css).toContain("--deck-block-title-fg: var(--deck-text, #000);");
  });
});

describe("renderDeck: styled.slide.tex(スタイル語彙)", () => {
  const deck = renderDeck(parseDeck(fixture("styled.slide.tex")));

  it("CSS 変数が生成される", () => {
    expect(deck.css).toContain("--deck-structure: #0F62FE;");
    expect(deck.css).toContain("--deck-alert: #DA1E28;");
    expect(deck.css).toContain(
      '--deck-font-main: "Noto Sans CJK JP", "Noto Sans CJK JP", "Noto Sans JP", "Hiragino Sans", "Yu Gothic", sans-serif;',
    );
  });

  it("main フォントは和文ローカルフォントへフォールバックする(CJK 近似・Linux 名も含む)", () => {
    const deck2 = renderDeck(parseDeck(fixture("japanese.slide.tex")));
    // \deckfont{main}{Noto Sans CJK JP} → 指定名 → 和文ローカル → サンス総称。
    // Linux でインストール名として現れうる Noto 名(Noto Sans CJK JP / Noto Sans JP)を含める。
    expect(deck2.css).toContain(
      '--deck-font-main: "Noto Sans CJK JP", "Noto Sans CJK JP", "Noto Sans JP", "Hiragino Sans", "Yu Gothic", sans-serif;',
    );
    expect(deck2.css).toContain('"Noto Sans JP"');
    // mono は指定されていないので main のみが出る。
    expect(deck2.css).not.toContain("--deck-font-mono");
  });

  it("mono フォントは Windows の Latin 等幅を総称の前に挟む(日本語 Windows でバックスラッシュが ¥ に見えない)", () => {
    const src = String.raw`\documentclass{beamer}
%% style:begin
\deckfont{mono}{JetBrains Mono}
%% style:end
\begin{document}
\begin{frame}{A}x\end{frame}
\end{document}
`;
    const css = renderDeck(parseDeck(src)).css;
    expect(css).toContain(
      '--deck-font-mono: "JetBrains Mono", Consolas, "Cascadia Mono", monospace;',
    );
  });

  it("等幅の共通末尾は Courier New を含まず、monospace の直前が Windows の Latin 等幅", () => {
    // Courier New を入れると macOS / Linux で Menlo や distro 既定の等幅の代わりに使われる。
    expect(MONO_FONT_FALLBACK).not.toContain("Courier New");
    expect(MONO_FONT_FALLBACK).toMatch(/(?:Consolas|"Cascadia Mono"), monospace$/);
  });

  it("ロゴとフッターが全フレームに入る(ページ番号付き)", () => {
    for (const frame of deck.frames) {
      expect(frame.html).toContain('class="deck-logo"');
      expect(frame.html).toContain('class="deck-footer"');
    }
    expect(deck.frames[0]?.html).toContain("1 / 3");
    expect(deck.frames[2]?.html).toContain("3 / 3");
    expect(deck.frames[0]?.html).toContain("ACME Corp.");
  });

  it("style 領域が無いデッキでは CSS も装飾も出ない", () => {
    const plain = renderDeck(parseDeck(fixture("basic.slide.tex")));
    expect(plain.css).toBe("");
    expect(plain.frames[0]?.html).not.toContain("deck-footer");
  });
});

describe("decktext display math", () => {
  it.each([
    "equation",
    "equation*",
    "align",
    "align*",
    "bracket",
  ])("renders %s as KaTeX and offers flow math for detachment", (kind) => {
    const expression =
      kind === "bracket" ? String.raw`\[x=1\]` : `\\begin{${kind}}x=1\\end{${kind}}`;
    const source = `\\begin{frame}[label=math]\n${expression}\n\\begin{deckcanvas}\n\\begin{decktext}[x=0,y=0,w=.5]\n${expression}\n\\end{decktext}\n\\end{deckcanvas}\n\\end{frame}`;
    const html = renderDeck(parseDeck(source)).frames[0]?.html ?? "";
    expect(html.match(/class="display-math"/g)).toHaveLength(2);
    expect(html.match(/class="katex"/g)).toHaveLength(2);
    expect(html.match(/data-flow-block="displayMath"/g)).toHaveLength(1);
    expect(html).not.toContain("data-detach-blocked");
    expect(html).not.toContain("math-error");
  });
});

it("renders trailing comments in canvas align without swallowing the closing environment", () => {
  const html =
    renderDeck(
      parseDeck(String.raw`\begin{frame}[label=math]\begin{deckcanvas}\begin{decktext}[x=0,y=0,w=.5]\begin{align*}a &= b % keep comment
\end{align*}\end{decktext}\end{deckcanvas}\end{frame}`),
    ).frames[0]?.html ?? "";
  expect(html).toContain('class="katex"');
  expect(html).not.toContain("katex-error");
});

describe("renderDeck: 背景画像(\\deckbackground)", () => {
  const deckSource = (style: string) => `\\documentclass[aspectratio=169]{beamer}
%% style:begin
${style}
%% style:end
\\title{T}
\\begin{document}
\\begin{frame}\\titlepage\\end{frame}
\\begin{frame}[plain]\\titlepage\\end{frame}
\\begin{frame}{Body}x\\end{frame}
\\begin{frame}[fragile]{Raw}
\\begin{weird}y\\end{weird}
\\end{frame}
\\end{document}`;
  const backgrounds = (deck: ReturnType<typeof renderDeck>) =>
    deck.frames.map((frame) => /<img class="deck-background" src="([^"]*)"/.exec(frame.html)?.[1]);

  it("表紙(\\titlepage を含むフレーム)は表紙用、それ以外は全体用の背景になる", () => {
    const deck = renderDeck(
      parseDeck(deckSource("\\deckbackground{all.png}\n\\deckbackground[title]{title.png}")),
    );
    expect(backgrounds(deck).slice(0, 3)).toEqual(["title.png", "title.png", "all.png"]);
  });

  it("表紙用が無ければ表紙も全体用になり、全体用が無ければ表紙用は表紙だけに出る", () => {
    expect(backgrounds(renderDeck(parseDeck(deckSource("\\deckbackground{all.png}"))))[0]).toBe(
      "all.png",
    );
    expect(
      backgrounds(renderDeck(parseDeck(deckSource("\\deckbackground[title]{title.png}")))).slice(
        0,
        3,
      ),
    ).toEqual(["title.png", "title.png", undefined]);
  });

  it("土台スタイル(全体用のみ)は表紙にも効き、%% style が上書きする。同じ枠は最後の指定が勝つ", () => {
    const baseStyle = { colors: {}, fonts: {}, background: { path: "base.png" } };
    expect(
      backgrounds(renderDeck(parseDeck(deckSource("")), undefined, { baseStyle })).slice(0, 3),
    ).toEqual(["base.png", "base.png", "base.png"]);
    expect(
      backgrounds(
        renderDeck(
          parseDeck(deckSource("\\deckbackground{a.png}\n\\deckbackground{b.png}")),
          undefined,
          { baseStyle },
        ),
      ).slice(0, 3),
    ).toEqual(["b.png", "b.png", "b.png"]);
    expect(
      backgrounds(
        renderDeck(parseDeck(deckSource("\\deckbackground[title]{t.png}")), undefined, {
          baseStyle,
        }),
      ).slice(0, 3),
    ).toEqual(["t.png", "t.png", "base.png"]);
  });

  it("PDF の背景はここでも出さない", () => {
    expect(
      backgrounds(renderDeck(parseDeck(deckSource("\\deckbackground[title]{t.pdf}")))).slice(0, 2),
    ).toEqual([undefined, undefined]);
  });

  it("styled.slide.tex は表紙だけ表紙用の背景になる", () => {
    const deck = renderDeck(parseDeck(fixture("styled.slide.tex")));
    expect(backgrounds(deck)).toEqual([
      "assets/title-background.png",
      "assets/background.png",
      "assets/background.png",
    ]);
  });
});
