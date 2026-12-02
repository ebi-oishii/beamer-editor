import { describe, expect, it } from "vitest";
import { parseDeck } from "../src/parser.js";
import {
  createPreviewStyleExtractor,
  extractPreviewStyle,
  graphicsPathsOf,
  joinImageSearchPath,
  mergePreviewStyles,
  orderedPreviewColorSources,
  parseLength,
  templateImagePaths,
  templateReferencesOf,
} from "../src/template.js";

const deckWithExtra = (extra: string) => `\\documentclass[aspectratio=169]{beamer}
%% preamble-extra:begin
${extra}
%% preamble-extra:end
\\begin{document}
\\begin{frame}{T}x\\end{frame}
\\end{document}
`;

describe("templateReferencesOf", () => {
  it("\\usetheme と \\usepackage を参照にし、同梱テーマとコメントは除く", () => {
    const source = deckWithExtra(`\\usetheme{corporate}
\\usetheme[hideothersubsections]{Berlin,acme}
% \\usetheme{commented}
\\usepackage[institute=Med]{templates/fau/beamerthemefau}
\\usepackage{tikz}`);
    const refs = templateReferencesOf(parseDeck(source));
    expect(refs.map((ref) => [ref.kind, ref.name, ref.file])).toEqual([
      ["theme", "corporate", "beamerthemecorporate.sty"],
      ["theme", "acme", "beamerthemeacme.sty"],
      ["package", "templates/fau/beamerthemefau", "templates/fau/beamerthemefau.sty"],
      ["package", "tikz", "tikz.sty"],
    ]);
    // span は元ソース上の \\usetheme{...} を指す。
    const first = refs[0];
    expect(source.slice(first?.span.start, first?.span.end)).toBe("\\usetheme{corporate}");
  });

  it("\\usetheme と \\usepackage が混在してもソース順で返す(後の指定が勝つ TeX の合成順に合わせる)", () => {
    const refs = templateReferencesOf(
      parseDeck(deckWithExtra("\\usepackage{templates/a/beamerthemea}\n\\usetheme{b}")),
    );
    expect(refs.map((ref) => ref.name)).toEqual(["templates/a/beamerthemea", "b"]);
  });

  it("preamble-extra が無ければ空", () => {
    const source = "\\documentclass{beamer}\n\\begin{document}\\end{document}\n";
    expect(templateReferencesOf(parseDeck(source))).toEqual([]);
  });
});

describe("extractPreviewStyle", () => {
  it("definecolor / setbeamercolor / フォント / logo / 背景 を標準記法から拾う", () => {
    const sty = `\\ProvidesPackage{beamerthemecorporate}
\\definecolor{corpblue}{HTML}{0f62fe}
\\definecolor{corpred}{RGB}{218,30,40}
\\definecolor{soft}{rgb}{0.5,0.5,1}
\\colorlet{accent}{corpred}
\\setbeamercolor{structure}{fg=corpblue}
\\setbeamercolor{alerted text}{fg=accent}
\\setbeamercolor*{normal text}{fg=black,bg=white}
\\setbeamercolor{background canvas}{bg=soft}
\\setbeamercolor{frametitle}{fg=corpblue} % 対応外の役割は無視
\\setsansfont[Scale=0.9]{Noto Sans CJK JP}
\\setmonofont{Source Han Code JP}
\\logo{\\includegraphics[height=0.6cm,width=0.08\\paperwidth]{templates/corporate/assets/logo.png}}
\\usebackgroundtemplate{\\includegraphics[width=\\paperwidth,height=\\paperheight]{templates/corporate/assets/background.png}}
`;
    expect(extractPreviewStyle(sty)).toEqual({
      colors: {
        structure: "0F62FE",
        alert: "DA1E28",
        text: "000000",
        background: "8080FF",
      },
      fonts: { main: "Noto Sans CJK JP", mono: "Source Han Code JP" },
      logo: {
        path: "templates/corporate/assets/logo.png",
        placement: { kind: "corner", width: { unit: "paperwidth", value: 0.08 } },
      },
      background: { path: "templates/corporate/assets/background.png" },
    });
  });

  it("pgfdeclareimage + pgfuseimage と setbeamertemplate{background canvas} も読む", () => {
    const sty = `\\pgfdeclareimage[width=1.2cm]{corplogo}{assets/logo}
\\logo{\\pgfuseimage{corplogo}}
\\setbeamertemplate{background canvas}{\\pgfuseimage{bg}}
\\pgfdeclareimage{bg}{assets/bg.png}
\\setbeamertemplate{footline}{\\insertframenumber}`;
    const style = extractPreviewStyle(sty);
    expect(style.logo).toEqual({
      path: "assets/logo",
      placement: { kind: "corner", width: { unit: "pt", value: 1.2 * 28.45 } },
    });
    expect(style.background).toEqual({ path: "assets/bg.png" });
  });

  it("ツールの語彙(\\deckcolor 等)が .sty にあれば読み、コメント行は無視する", () => {
    const sty = `\\deckcolor{structure}{112233}
% \\deckcolor{alert}{FFFFFF}
\\deckfont{main}{Hiragino Sans}
\\decklogo[x=0.900,y=0.020,w=0.080]{assets/logo.pdf}
\\deckfooter{ACME --- Confidential}`;
    expect(extractPreviewStyle(sty)).toEqual({
      colors: { structure: "112233" },
      fonts: { main: "Hiragino Sans" },
      logo: {
        path: "assets/logo.pdf",
        placement: { kind: "canvas", x: 0.9, y: 0.02, width: 0.08 },
      },
      footer: "ACME --- Confidential",
    });
  });

  it("解釈できない色式(補色・モデル指定・色の参照など)は落とし、他は保つ", () => {
    for (const expression of [
      "-red",
      "rgb:red,1;blue,2",
      "structure.fg!50",
      "red!abc!blue",
      "red!-20!blue",
      "red!50!nosuchcolor",
      "red!",
      "nosuchcolor",
    ]) {
      const style = extractPreviewStyle(
        `\\setbeamercolor{structure}{fg=${expression}}\\setbeamercolor{alerted text}{fg=red}`,
      );
      expect(style.colors, expression).toEqual({ alert: "FF0000" });
    }
  });
});

describe("xcolor の混色式", () => {
  /** \colorlet で色式を読み、structure に使って RRGGBB を取り出す。 */
  const mix = (expression: string, preamble = "") =>
    extractPreviewStyle(
      `${preamble}\\colorlet{probe}{${expression}}\\setbeamercolor{structure}{fg=probe}`,
    ).colors.structure;

  // 期待値は Tectonic(xcolor)で \extractcolorspecs した値を 255 倍して丸めたもの。
  it("a!p!b は p% の a と残りの b、a!p は残りを white で混ぜる", () => {
    expect(mix("red!75!black")).toBe("BF0000"); // rgb:0.75,0,0
    expect(mix("blue!6")).toBe("F0F0FF"); // rgb:0.94,0.94,1
    expect(mix("black!20")).toBe("CCCCCC"); // gray:0.8
    expect(mix("red!33.3!blue")).toBe("5500AA"); // rgb:0.333,0,0.667
  });

  it("連鎖は左から順に、途中の結果を次の a として混ぜる", () => {
    expect(mix("red!30!green!40!blue")).toBe("1F4799"); // rgb:0.12,0.28,0.6
    expect(mix("red!30!green!40")).toBe("B8E099"); // rgb:0.72,0.88,0.6
  });

  it("\\definecolor / \\colorlet の名前も混ぜられ、割合は 0〜100 に丸める", () => {
    expect(mix("corp!50!white", "\\definecolor{corp}{HTML}{0F62FE}")).toBe("87B1FF");
    expect(mix("mid!50", "\\colorlet{mid}{red!40!blue}")).toBe("B380CC");
    expect(mix("red!150!blue")).toBe("FF0000");
    expect(mix("red!0!blue")).toBe("0000FF");
  });

  it("\\setbeamercolor の値にも直接書ける", () => {
    expect(
      extractPreviewStyle("\\setbeamercolor{alerted text}{fg=red!75!black}").colors.alert,
    ).toBe("BF0000");
  });

  it("文書ごとの最終パレットは先行テンプレートの色名を後続層で使い、別文書へ漏らさない", () => {
    const extract = createPreviewStyleExtractor([
      "\\definecolor{corpblue}{HTML}{123456}",
      "\\setbeamercolor{block title}{fg=white,bg=corpblue!75!black}",
    ]);
    expect(extract("\\setbeamercolor{block title}{fg=white,bg=corpblue!75!black}").blocks).toEqual({
      colors: { normal: { titleFg: "FFFFFF", titleBg: "0E2741" } },
    });
    expect(extractPreviewStyle("\\setbeamercolor{structure}{fg=corpblue}").colors).toEqual({});
  });

  it("最終パレットは後の定義を使い、alias は代入時点の値を保持する", () => {
    const extract = createPreviewStyleExtractor([
      "\\definecolor{brand}{HTML}{123456}\\colorlet{snapshot}{brand}",
      "\\definecolor{brand}{RGB}{0,0,255}",
    ]);
    expect(extract("\\setbeamercolor{block title}{bg=brand}").blocks?.colors.normal?.titleBg).toBe(
      "0000FF",
    );
    expect(extract("\\setbeamercolor{block body}{bg=snapshot}").blocks?.colors.normal?.bodyBg).toBe(
      "123456",
    );
    const unsupported = createPreviewStyleExtractor([
      "\\definecolor{brand}{HTML}{123456}",
      "\\definecolor{brand}{cmyk}{1,1,0,0.4}",
    ]);
    expect(
      unsupported("\\setbeamercolor{block title}{bg=brand}").blocks?.colors.normal?.titleBg,
    ).toBe(false);
  });

  it("テンプレートの色定義を preamble-extra の読み込み位置へ挿入する", () => {
    const preamble =
      "\\definecolor{band}{HTML}{0000FF}\n\\usetheme{corporate}\n\\definecolor{band}{HTML}{FFFF00}";
    const sources = orderedPreviewColorSources(preamble, [
      { index: preamble.indexOf("\\usetheme"), text: "\\colorlet{snapshot}{band}" },
    ]);
    const extract = createPreviewStyleExtractor(sources);
    expect(extract("\\setbeamercolor{block title}{bg=band}").blocks?.colors.normal?.titleBg).toBe(
      "FFFF00",
    );
    expect(extract("\\setbeamercolor{block body}{bg=snapshot}").blocks?.colors.normal?.bodyBg).toBe(
      "0000FF",
    );
  });
});

describe("ブロックの配色と形", () => {
  const ISSUE_193 = `\\setbeamertemplate{blocks}[rounded][shadow=true]
\\setbeamercolor{block title}{bg=blue!75!black,fg=white}
\\setbeamercolor{block body}{bg=blue!6,fg=black}
\\setbeamercolor{block title alerted}{bg=red!75!black,fg=white}
\\setbeamercolor{block body alerted}{bg=red!6,fg=black}
\\setbeamercolor{block title example}{bg=green!50!black,fg=white}
\\setbeamercolor{block body example}{bg=green!6,fg=black}`;

  it("block title / block body(alerted / example 含む)と角丸・影を読む", () => {
    expect(extractPreviewStyle(ISSUE_193)).toEqual({
      colors: {},
      fonts: {},
      blocks: {
        colors: {
          normal: { titleBg: "0000BF", titleFg: "FFFFFF", bodyBg: "F0F0FF", bodyFg: "000000" },
          alerted: { titleBg: "BF0000", titleFg: "FFFFFF", bodyBg: "FFF0F0", bodyFg: "000000" },
          example: { titleBg: "008000", titleFg: "FFFFFF", bodyBg: "F0FFF0", bodyFg: "000000" },
        },
        shape: { rounded: true, shadow: true },
      },
    });
  });

  it("書かれた種類・部位だけを持ち、alerted / example へは継がせない(継承はプレビュー側)", () => {
    const style = extractPreviewStyle(
      "\\setbeamercolor{block title}{bg=blue}\\setbeamercolor{block body}{bg=white}",
    );
    expect(style.blocks).toEqual({ colors: { normal: { titleBg: "0000FF", bodyBg: "FFFFFF" } } });
  });

  it("* 付きは先行する配色とタイトルの親を解除し、色名内の空白の揺れも読む", () => {
    const style = extractPreviewStyle(`\\setbeamercolor{block title alerted}{bg=red,fg=white}
\\setbeamercolor*{block  title alerted}{use=structure,parent=alerted text,bg=red!75!black}
\\setbeamercolor{block body example}{fg=structure.fg,bg=-green}`);
    expect(style.blocks).toEqual({
      colors: {
        alerted: { titleBg: "BF0000", titleFg: null, titleParentCleared: true },
        example: { bodyFg: false, bodyBg: false },
      },
    });
  });

  it("* の前後に空白やコメントがあっても先行する配色と title の親を解除する", () => {
    expect(
      extractPreviewStyle(`\\setbeamercolor{block title}{fg=white,bg=blue}
\\setbeamercolor % comment
* % comment
{block title}{bg=yellow}`).blocks,
    ).toEqual({
      colors: { normal: { titleFg: null, titleBg: "FFFF00", titleParentCleared: true } },
    });
  });

  it("コメント後の実際の空行は引数探索を打ち切り、連続するコメント行は許す", () => {
    const base = "\\setbeamercolor{block title}{fg=white,bg=blue}\n";
    expect(
      extractPreviewStyle(`${base}\\setbeamercolor % comment

*{block title}{bg=yellow}`).blocks,
    ).toEqual({ colors: { normal: { titleFg: "FFFFFF", titleBg: "0000FF" } } });
    expect(
      extractPreviewStyle(`${base}\\setbeamercolor % first
% second
* % third
% fourth
{block title}{bg=yellow}`).blocks,
    ).toEqual({
      colors: { normal: { titleFg: null, titleBg: "FFFF00", titleParentCleared: true } },
    });
  });

  it("空行を越えて * は読まない", () => {
    expect(
      extractPreviewStyle("\\setbeamercolor\n\n*{block title}{bg=yellow}").blocks,
    ).toBeUndefined();
  });

  it("解釈不能な bg は明示的な解除と区別し、fg を保持する", () => {
    for (const background of ["structure.fg!75!black", "cmykbg", "NavyBlue"]) {
      const definition = background === "cmykbg" ? "\\definecolor{cmykbg}{cmyk}{0,1,1,0}\n" : "";
      expect(
        extractPreviewStyle(
          `${definition}\\setbeamercolor{block title}{bg=blue,fg=black}\n` +
            `\\setbeamercolor{block title}{use=structure,fg=white,bg=${background}}`,
        ).blocks,
        background,
      ).toEqual({ colors: { normal: { titleFg: "FFFFFF", titleBg: false } } });
    }
  });

  it("対応済み bg と fg だけの指定は引き続き抽出する", () => {
    expect(
      extractPreviewStyle("\\setbeamercolor{block title}{fg=white,bg=blue!75!black}").blocks,
    ).toEqual({ colors: { normal: { titleFg: "FFFFFF", titleBg: "0000BF" } } });
    expect(extractPreviewStyle("\\setbeamercolor{block title}{fg=white}").blocks).toEqual({
      colors: { normal: { titleFg: "FFFFFF" } },
    });
  });

  it("block body でも fg だけの再指定で未対応 bg を解除しない", () => {
    expect(
      extractPreviewStyle(`\\setbeamercolor{block body}{bg=NavyBlue}
\\setbeamercolor{block body}{fg=black}`).blocks,
    ).toEqual({ colors: { normal: { bodyFg: "000000", bodyBg: false } } });
  });

  it("空の色指定は該当するスロットだけを解除する", () => {
    expect(
      extractPreviewStyle(`\\setbeamercolor{block title}{fg=red,bg=blue}
\\setbeamercolor{block title}{bg= }
\\setbeamercolor{block body}{fg=black,bg=yellow}
\\setbeamercolor{block body}{fg=}`).blocks,
    ).toEqual({
      colors: { normal: { titleFg: "FF0000", titleBg: null, bodyFg: null, bodyBg: "FFFF00" } },
    });
  });

  it("解釈不能な fg は明示指定として背景色とともにマージし、空指定とは区別する", () => {
    const earlier = extractPreviewStyle(`\\setbeamercolor{block title}{fg=yellow,bg=yellow}
\\setbeamercolor{block body example}{fg=white,bg=white}`);
    const later = extractPreviewStyle(`\\setbeamercolor{block title}{fg=brandtext}
\\setbeamercolor{block body example}{fg=structure.fg}`);
    expect(mergePreviewStyles(earlier, later).blocks).toEqual({
      colors: {
        normal: { titleFg: false, titleBg: "FFFF00" },
        example: { bodyFg: false, bodyBg: "FFFFFF" },
      },
    });
    expect(extractPreviewStyle("\\setbeamercolor{block title}{fg=,bg=yellow}").blocks).toEqual({
      colors: { normal: { titleFg: null, titleBg: "FFFF00" } },
    });
  });

  it("同じ指定内では最後の bg で可否を決め、古い bg を復活させない", () => {
    expect(
      extractPreviewStyle("\\setbeamercolor{block title}{bg=blue,fg=white,bg=NavyBlue}").blocks,
    ).toEqual({ colors: { normal: { titleFg: "FFFFFF", titleBg: false } } });
    expect(
      extractPreviewStyle("\\setbeamercolor{block title}{bg=NavyBlue,fg=white,bg=blue}").blocks,
    ).toEqual({ colors: { normal: { titleFg: "FFFFFF", titleBg: "0000FF" } } });
  });

  it("ブロックの指定が無ければ blocks を持たない", () => {
    expect(extractPreviewStyle("\\setbeamercolor{structure}{fg=red}").blocks).toBeUndefined();
  });

  it("形は \\setbeamertemplate{blocks} と \\useinnertheme{rounded} の記述順で後が勝つ", () => {
    const shape = (source: string) => extractPreviewStyle(source).blocks?.shape;
    expect(shape("\\setbeamertemplate{blocks}[rounded]")).toEqual({ rounded: true, shadow: false });
    expect(shape("\\setbeamertemplate{blocks}[rounded][shadow]")).toEqual({
      rounded: true,
      shadow: true,
    });
    expect(shape("\\setbeamertemplate{blocks}[rounded][shadow=false]")).toEqual({
      rounded: true,
      shadow: false,
    });
    expect(shape("\\useinnertheme[shadow]{rounded}")).toEqual({ rounded: true, shadow: true });
    expect(shape("\\useinnertheme[shadow=true]{rounded}")).toEqual({ rounded: true, shadow: true });
    expect(shape("\\useinnertheme{rounded}")).toEqual({ rounded: true, shadow: false });
    expect(shape("\\useinnertheme[shadow]{rounded}\n\\setbeamertemplate{blocks}[default]")).toEqual(
      { rounded: false, shadow: false },
    );
    expect(shape("\\setbeamertemplate{blocks}[default]\n\\useinnertheme{rounded}")).toEqual({
      rounded: true,
      shadow: false,
    });
    // 他の内側テーマ・コメントアウトは形を変えない。
    expect(
      shape("\\useinnertheme{circles}\n% \\setbeamertemplate{blocks}[rounded]"),
    ).toBeUndefined();
  });
});

describe("parseLength / mergePreviewStyles / templateImagePaths", () => {
  it("長さ指定を pt か係数に解釈する", () => {
    expect(parseLength("1cm")).toEqual({ unit: "pt", value: 28.45 });
    expect(parseLength(" 10 mm ")).toEqual({ unit: "pt", value: 28.45 });
    expect(parseLength("0.1\\paperwidth")).toEqual({ unit: "paperwidth", value: 0.1 });
    expect(parseLength("\\textwidth")).toEqual({ unit: "textwidth", value: 1 });
    expect(parseLength("2em")).toBeNull();
  });

  it("後のスタイルが前を上書きする", () => {
    const merged = mergePreviewStyles(
      { colors: { structure: "111111", alert: "222222" }, fonts: { main: "A" } },
      { colors: { structure: "333333" }, fonts: {}, footer: "f" },
    );
    expect(merged).toEqual({
      colors: { structure: "333333", alert: "222222" },
      fonts: { main: "A" },
      footer: "f",
    });
  });

  it("ブロックの配色は種類・キーごとに、形は丸ごと後のスタイルが上書きする", () => {
    const merged = mergePreviewStyles(
      {
        colors: {},
        fonts: {},
        blocks: {
          colors: {
            normal: { titleBg: "111111", bodyBg: "222222" },
            alerted: { titleBg: "333333" },
          },
          shape: { rounded: true, shadow: true },
        },
      },
      { colors: {}, fonts: {} },
      {
        colors: {},
        fonts: {},
        blocks: {
          colors: { normal: { titleBg: "444444" }, example: { bodyFg: "555555" } },
          shape: { rounded: false, shadow: false },
        },
      },
    );
    expect(merged.blocks).toEqual({
      colors: {
        normal: { titleBg: "444444", bodyBg: "222222" },
        alerted: { titleBg: "333333" },
        example: { bodyFg: "555555" },
      },
      shape: { rounded: false, shadow: false },
    });
    expect(mergePreviewStyles({ colors: {}, fonts: {} }).blocks).toBeUndefined();
    expect(
      mergePreviewStyles(
        { colors: {}, fonts: {}, blocks: { colors: {}, shape: { rounded: true, shadow: false } } },
        { colors: {}, fonts: {}, blocks: { colors: { normal: { titleFg: "FFFFFF" } } } },
      ).blocks,
    ).toEqual({
      colors: { normal: { titleFg: "FFFFFF" } },
      shape: { rounded: true, shadow: false },
    });
  });

  it("未対応の bg は fg だけの上書き後も残り、bg の上書きや解除で解消する", () => {
    const previous = extractPreviewStyle("\\setbeamercolor{block title}{fg=red,bg=blue}");
    const unsupported = extractPreviewStyle("\\setbeamercolor{block title}{bg=NavyBlue}");
    const white = extractPreviewStyle("\\setbeamercolor{block title}{fg=white}");
    const merged = mergePreviewStyles(previous, mergePreviewStyles(unsupported, white));
    expect(merged).toEqual(mergePreviewStyles(previous, unsupported, white));
    expect(merged.blocks).toEqual({ colors: { normal: { titleFg: "FFFFFF", titleBg: false } } });
    for (const [value, bg] of [
      ["yellow", "FFFF00"],
      ["", null],
    ] as const) {
      const override = extractPreviewStyle(`\\setbeamercolor{block title}{bg=${value}}`);
      expect(mergePreviewStyles(merged, override).blocks).toEqual({
        colors: { normal: { titleFg: "FFFFFF", titleBg: bg } },
      });
    }
    expect(previous.blocks).toEqual({
      colors: { normal: { titleFg: "FF0000", titleBg: "0000FF" } },
    });
  });

  it("マージ済みの * 付き宣言でも対象部位の先行色を解除する", () => {
    const previous = extractPreviewStyle(`\\setbeamercolor{block title alerted}{fg=white,bg=blue}
\\setbeamercolor{block body alerted}{fg=red,bg=yellow}`);
    const clear = extractPreviewStyle("\\setbeamercolor*{block title alerted}{}");
    const bg = extractPreviewStyle("\\setbeamercolor{block title alerted}{bg=yellow}");
    expect(mergePreviewStyles(previous, mergePreviewStyles(clear, bg)).blocks).toEqual({
      colors: {
        alerted: {
          titleFg: null,
          titleBg: "FFFF00",
          titleParentCleared: true,
          bodyFg: "FF0000",
          bodyBg: "FFFF00",
        },
      },
    });
  });

  it(".sty が参照する画像パスを列挙する", () => {
    expect(
      templateImagePaths(
        "\\includegraphics[width=1cm]{a.png} % \\includegraphics{no.png}\n\\pgfdeclareimage{x}{b} \\includegraphics{a.png}",
      ),
    ).toEqual(["a.png", "b"]);
  });
});

describe("背景・ロゴ抽出の書き方の揺れ(#192)", () => {
  const bg = (source: string) => extractPreviewStyle(source).background?.path;

  it("コマンド名と引数の間の空白・改行・コメントを許す", () => {
    expect(bg("\\usebackgroundtemplate {\\includegraphics{a.png}}")).toBe("a.png");
    expect(bg("\\usebackgroundtemplate\n  {\\includegraphics{a.png}}")).toBe("a.png");
    expect(bg("\\setbeamertemplate{background}%\n{\\includegraphics{b.png}}")).toBe("b.png");
    expect(
      bg("\\setbeamertemplate {background canvas} % 説明\n % 続き\n {\\includegraphics{c.png}}"),
    ).toBe("c.png");
    expect(bg("\\usebackgroundtemplate{\\includegraphics [width=\\paperwidth] {d.png}}")).toBe(
      "d.png",
    );
  });

  it("空行(\\par)は越えて引数を探さない", () => {
    expect(bg("\\usebackgroundtemplate\n\n{\\includegraphics{a.png}}")).toBeUndefined();
    expect(bg("\\setbeamertemplate{background}\n\n{\\includegraphics{a.png}}")).toBeUndefined();
    // コメントだけの行は空行ではない。
    expect(bg("\\usebackgroundtemplate\n%\n{\\includegraphics{a.png}}")).toBe("a.png");
  });

  it("\\addtobeamertemplate{background} の前・後どちらの画像も背景になる", () => {
    expect(bg("\\addtobeamertemplate{background}{\\includegraphics{pre.png}}{}")).toBe("pre.png");
    expect(bg("\\addtobeamertemplate{background canvas}{}{\\includegraphics{post.png}}")).toBe(
      "post.png",
    );
    expect(bg("\\addtobeamertemplate{headline}{}{\\includegraphics{no.png}}")).toBeUndefined();
  });

  it("背景のコマンドはコマンドの種類をまたいでソース順に最後が勝つ", () => {
    expect(
      bg(
        "\\addtobeamertemplate{background}{}{\\includegraphics{first.png}}\n\\usebackgroundtemplate{\\includegraphics{last.png}}",
      ),
    ).toBe("last.png");
  });

  it("\\newcommand / \\def で単純な文字列に定義された画像パスを展開する", () => {
    const use = "\\usebackgroundtemplate{\\includegraphics{\\bgimage}}";
    expect(bg(`\\newcommand{\\bgimage}{images/bg.png}\n${use}`)).toBe("images/bg.png");
    expect(bg(`\\newcommand\\bgimage{images/bg.png}\n${use}`)).toBe("images/bg.png");
    expect(bg(`\\renewcommand{\\bgimage}{x.png}\n\\renewcommand{\\bgimage}{y.png}\n${use}`)).toBe(
      "y.png",
    );
    expect(bg(`\\def\\bgimage{images/bg.png}\n${use}`)).toBe("images/bg.png");
    // 本文がマクロを含む・未定義のときは展開しない。
    expect(bg(`\\newcommand{\\bgimage}{\\dir/bg.png}\n${use}`)).toBe("\\bgimage");
    expect(bg(use)).toBe("\\bgimage");
    // コメントの中の定義は見ない。
    expect(bg(`% \\newcommand{\\bgimage}{no.png}\n${use}`)).toBe("\\bgimage");
  });

  it("展開は .sty の画像一覧(L023 用)にも効く", () => {
    expect(templateImagePaths("\\newcommand{\\img}{a.png}\n\\includegraphics{\\img}")).toEqual([
      "a.png",
    ]);
  });
});

describe("graphicsPathsOf / imageSearchPaths", () => {
  it("\\graphicspath の探索ディレクトリを出現順に拾い、コメントの中は見ない", () => {
    expect(
      graphicsPathsOf(
        "% \\graphicspath{{old/}}\n\\graphicspath{ {images/} {figs/} }\n\\graphicspath{{images/}{../shared/}}",
      ),
    ).toEqual(["images/", "figs/", "../shared/"]);
    expect(graphicsPathsOf("\\includegraphics{a.png}")).toEqual([]);
  });

  it("extractPreviewStyle が探索ディレクトリを載せ、mergePreviewStyles は連結して重複を除く", () => {
    const a = extractPreviewStyle(
      "\\graphicspath{{images/}}\n\\usebackgroundtemplate{\\includegraphics{bg.png}}",
    );
    expect(a.imageSearchPaths).toEqual(["images/"]);
    expect(a.background).toEqual({ path: "bg.png" });
    expect(extractPreviewStyle("\\setsansfont{X}").imageSearchPaths).toBeUndefined();
    const merged = mergePreviewStyles(a, {
      colors: {},
      fonts: {},
      imageSearchPaths: ["figs/", "images/"],
    });
    expect(merged.imageSearchPaths).toEqual(["images/", "figs/"]);
    expect(mergePreviewStyles(a, { colors: {}, fonts: {} }).imageSearchPaths).toEqual(["images/"]);
  });

  it("joinImageSearchPath は ./ と末尾の / を整える", () => {
    expect(joinImageSearchPath("images/", "bg.png")).toBe("images/bg.png");
    expect(joinImageSearchPath("./images", "bg.png")).toBe("images/bg.png");
    expect(joinImageSearchPath("./", "bg.png")).toBe("bg.png");
    expect(joinImageSearchPath("../x/", "bg.png")).toBe("../x/bg.png");
  });
});

describe("\\deckbackground を .sty で読む", () => {
  it("無印は全スライドの背景、[title] は土台では無視する", () => {
    expect(extractPreviewStyle("\\deckbackground{a.png}").background).toEqual({ path: "a.png" });
    expect(extractPreviewStyle("\\deckbackground[title]{t.png}").background).toBeUndefined();
  });
});
