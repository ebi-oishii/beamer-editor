import { parseDeck } from "@beamer-editor/core";
import { editingPreviewOptions } from "@beamer-editor/html-export";
import { describe, expect, it } from "vitest";
import { renderDocument } from "../src/document-controller";
import {
  baseStyleOf,
  imageExists,
  resolveImagePath,
  resolveTemplate,
  type TemplateFileSystem,
  templateStatuses,
} from "../src/templates";

/** 相対パス → 内容 のフェイク fs。templates/ 配下のディレクトリ名は登録パスから導く。 */
function fakeFs(files: Record<string, string>): TemplateFileSystem {
  return {
    isFile: (relativePath) => Object.hasOwn(files, relativePath),
    readFile: (relativePath) => files[relativePath] ?? null,
    templateDirs: () =>
      [
        ...new Set(
          Object.keys(files)
            .filter((key) => key.startsWith("templates/"))
            .map((key) => key.split("/")[1] as string),
        ),
      ].sort(),
  };
}

const deckWithExtra = (extra: string) => `\\documentclass[aspectratio=169]{beamer}
%% preamble-extra:begin
${extra}
%% preamble-extra:end
%% style:begin
\\deckcolor{alert}{AA0000}
%% style:end
\\begin{document}
\\begin{frame}{T}x\\end{frame}
\\end{document}
`;

const CORPORATE_STY = `\\definecolor{corpblue}{HTML}{0F62FE}
\\setbeamercolor{structure}{fg=corpblue}
\\logo{\\includegraphics[width=0.08\\paperwidth]{templates/corporate/assets/logo.png}}
\\usebackgroundtemplate{\\includegraphics{templates/corporate/assets/background}}
`;

describe("resolveTemplate / templateStatuses", () => {
  it("\\usetheme はデッキ直下、無ければ templates/*/ から beamertheme<X>.sty を探す", () => {
    const doc = parseDeck(deckWithExtra("\\usetheme{corporate}\\usetheme{acme}"));
    const fs = fakeFs({
      "templates/corporate/beamerthemecorporate.sty": CORPORATE_STY,
      "beamerthemeacme.sty": "\\setbeamercolor{structure}{fg=red}",
    });
    const statuses = templateStatuses(doc, fs);
    expect(statuses.map((s) => [s.reference.name, s.resolvedPath])).toEqual([
      ["corporate", "templates/corporate/beamerthemecorporate.sty"],
      ["acme", "beamerthemeacme.sty"],
    ]);
  });

  it("\\usepackage はパスどおりに探し、見つからなければ null", () => {
    const doc = parseDeck(
      deckWithExtra("\\usepackage{templates/fau/beamerthemefau}\\usepackage{tikz}"),
    );
    const fs = fakeFs({ "templates/fau/beamerthemefau.sty": "" });
    const statuses = templateStatuses(doc, fs);
    expect(statuses.map((s) => s.resolvedPath)).toEqual(["templates/fau/beamerthemefau.sty", null]);
    const first = statuses[0]?.reference;
    if (!first) throw new Error("ref missing");
    expect(resolveTemplate(first, fakeFs({}))).toBeNull();
  });

  it("画像は拡張子なしの参照も TeX と同じ順で探し、欠損だけを報告する", () => {
    const fs = fakeFs({
      "templates/corporate/beamerthemecorporate.sty": CORPORATE_STY,
      "templates/corporate/assets/logo.png": "",
      "templates/corporate/assets/background.png": "",
    });
    expect(imageExists("templates/corporate/assets/background", fs)).toBe(true);
    expect(imageExists("templates/corporate/assets/missing", fs)).toBe(false);
    expect(resolveImagePath("templates/corporate/assets/background", fs)).toBe(
      "templates/corporate/assets/background.png",
    );
    expect(resolveImagePath("templates/corporate/assets/logo.png", fs)).toBe(
      "templates/corporate/assets/logo.png",
    );
    expect(resolveImagePath("templates/corporate/assets/missing", fs)).toBeNull();
    const doc = parseDeck(deckWithExtra("\\usetheme{corporate}"));
    expect(templateStatuses(doc, fs)[0]?.missingImages).toEqual([]);
    const without = fakeFs({ "templates/corporate/beamerthemecorporate.sty": CORPORATE_STY });
    expect(templateStatuses(doc, without)[0]?.missingImages).toEqual([
      "templates/corporate/assets/logo.png",
      "templates/corporate/assets/background",
    ]);
  });
});

describe("baseStyleOf", () => {
  it("テンプレート → preamble-extra の順で重ね、%% style は renderer 側で上書きする前提", () => {
    const doc = parseDeck(
      deckWithExtra("\\usetheme{corporate}\n\\setbeamercolor{structure}{fg=black}"),
    );
    const fs = fakeFs({ "templates/corporate/beamerthemecorporate.sty": CORPORATE_STY });
    const style = baseStyleOf(doc, fs);
    // preamble-extra の \\setbeamercolor がテンプレートの structure を上書きする。
    expect(style.colors).toEqual({ structure: "000000" });
    expect(style.logo?.path).toBe("templates/corporate/assets/logo.png");
    expect(style.background).toEqual({ path: "templates/corporate/assets/background" });
    // %% style(alert)はここには含まれない。
    expect(style.colors.alert).toBeUndefined();
  });

  it("拡張子省略の画像は見つかった実ファイルのパスにし、見つからなければ元の参照を残す", () => {
    const doc = parseDeck(deckWithExtra("\\usetheme{corporate}"));
    const style = baseStyleOf(
      doc,
      fakeFs({
        "templates/corporate/beamertheme corporate.sty": "",
        "templates/corporate/beamerthemecorporate.sty": CORPORATE_STY,
        "templates/corporate/assets/logo.png": "",
        "templates/corporate/assets/background.png": "",
      }),
    );
    // Webview は拡張子付きの実パスでしか読めない(TeX の拡張子探索は Webview には無い)。
    expect(style.background).toEqual({ path: "templates/corporate/assets/background.png" });
    expect(style.logo?.path).toBe("templates/corporate/assets/logo.png");
    const missing = baseStyleOf(
      doc,
      fakeFs({ "templates/corporate/beamerthemecorporate.sty": CORPORATE_STY }),
    );
    expect(missing.background).toEqual({ path: "templates/corporate/assets/background" });
  });

  it("テンプレートが無くても preamble-extra の標準記法だけで土台を作る", () => {
    const doc = parseDeck(deckWithExtra("\\setbeamercolor{alerted text}{fg=red}"));
    expect(baseStyleOf(doc, fakeFs({})).colors).toEqual({ alert: "FF0000" });
  });

  it("ブロックの配色と形もテンプレート → preamble-extra の順に重ねる", () => {
    const doc = parseDeck(
      deckWithExtra(
        "\\usetheme{corporate}\n\\setbeamercolor{block title}{bg=red!75!black}\n\\setbeamertemplate{blocks}[default]",
      ),
    );
    const fs = fakeFs({
      "templates/corporate/beamerthemecorporate.sty":
        "\\useinnertheme[shadow]{rounded}\n\\setbeamercolor{block title}{bg=blue,fg=white}",
    });
    expect(baseStyleOf(doc, fs).blocks).toEqual({
      colors: { normal: { titleBg: "BF0000", titleFg: "FFFFFF" } },
      shape: { rounded: false, shadow: false },
    });
  });

  it("テンプレートで定義した色名を preamble-extra のブロック混色で使う", () => {
    const source = deckWithExtra(
      "\\usetheme{corporate}\n\\setbeamercolor{block title}{fg=white,bg=corpblue!75!black}",
    ).replace("\\begin{frame}{T}x", "\\begin{frame}{T}\\begin{block}{見出し}本文\\end{block}");
    const fs = fakeFs({
      "beamerthemecorporate.sty": "\\definecolor{corpblue}{HTML}{123456}",
    });
    const { deck } = renderDocument(source, 1, (doc) => editingPreviewOptions(doc, fs));
    expect(deck.css).toContain("--deck-block-title-fg: #FFFFFF;");
    expect(deck.css).toContain("--deck-block-title-bg: #0E2741;");
    expect(deck.frames[0]?.html).toContain('class="beamer-block block-title-filled"');
  });

  it("テーマ読込の前の色定義とテーマ内 alias の時点値を描画に使う", () => {
    const source = deckWithExtra(`\\definecolor{brand}{HTML}{0000FF}
\\usetheme{corporate}
\\definecolor{brand}{HTML}{FFFF00}
\\setbeamercolor{block title}{bg=snapshot}`).replace(
      "\\begin{frame}{T}x",
      "\\begin{frame}{T}\\begin{block}{見出し}本文\\end{block}",
    );
    const fs = fakeFs({
      "beamerthemecorporate.sty": "\\colorlet{snapshot}{brand}",
    });
    const { deck } = renderDocument(source, 1, (doc) => editingPreviewOptions(doc, fs));
    expect(deck.css).toContain("--deck-block-title-bg: #0000FF;");
    expect(deck.frames[0]?.html).toContain('class="beamer-block block-title-filled"');
  });

  it.each([
    {
      name: "テーマのブロック背景を preamble-extra で再定義した色名で描く",
      theme: "\\definecolor{band}{HTML}{0000FF}\\setbeamercolor{block title}{fg=blue,bg=band}",
      extra: "\\definecolor{band}{HTML}{FFFF00}",
      fg: "#0000FF",
      bg: "#FFFF00",
    },
    {
      name: "テーマの colorlet より後の definecolor を使う",
      theme: "\\colorlet{band}{blue}\\definecolor{band}{HTML}{FFFF00}",
      extra: "\\setbeamercolor{block title}{fg=blue,bg=band}",
      fg: "#0000FF",
      bg: "#FFFF00",
    },
    {
      name: "未対応の背景色のあとに文字色を指定",
      theme: "\\definecolor{darkbrand}{cmyk}{1,1,0,0.4}\\setbeamercolor{block title}{bg=darkbrand}",
      extra: "\\setbeamercolor{block title}{fg=white}",
      fg: undefined,
      bg: undefined,
    },
    {
      name: "解釈不能な文字色は黄色の帯で黒に近似する",
      theme: `\\definecolor{brandtext}{HTML}{000000}
\\setbeamercolor{block title}{fg=yellow}
\\setbeamercolor{block title}{fg=brandtext,bg=yellow}`,
      extra: "\\definecolor{brandtext}{cmyk}{0,0,0,1}",
      fg: "#000000",
      bg: "#FFFF00",
    },
    {
      name: "テーマの未対応文字色は濃い青の帯で白に近似する",
      theme: "\\definecolor{band}{HTML}{3333B3}\\setbeamercolor{block title}{fg=white,bg=band}",
      extra: "\\definecolor{brandtext}{cmyk}{0,0,0,0}\\setbeamercolor{block title}{fg=brandtext}",
      fg: "#FFFFFF",
      bg: "#3333B3",
    },
    {
      name: "空白を挟んだ * 付きで先行する文字色を解除",
      theme: "\\setbeamercolor{block title}{fg=white,bg=blue}",
      extra: "\\setbeamercolor *{block title}{bg=yellow}",
      fg: "var(--deck-text, #000)",
      bg: "#FFFF00",
    },
    {
      name: "空の bg で背景色だけを解除",
      theme: "\\setbeamercolor{block title}{fg=red,bg=blue}",
      extra: "\\setbeamercolor{block title}{bg=}",
      fg: "#FF0000",
      bg: undefined,
    },
  ])("ブロックの表示に反映する ($name)", ({ theme, extra, fg, bg }) => {
    const fs = fakeFs({ "beamerthemecorporate.sty": theme });
    for (const source of [`\\usetheme{corporate}\n${extra}`, `${theme}\n${extra}`]) {
      const text = deckWithExtra(source).replace(
        "\\begin{frame}{T}x",
        "\\begin{frame}{T}\\begin{block}{見出し}本文\\end{block}",
      );
      const { deck } = renderDocument(text, 1, (doc) => editingPreviewOptions(doc, fs));
      expect(deck.css.match(/--deck-block-title-fg: ([^;]+);/)?.[1]).toBe(fg);
      expect(deck.css.match(/--deck-block-title-bg: ([^;]+);/)?.[1]).toBe(bg);
      expect(deck.frames[0]?.html).toContain(
        bg ? 'class="beamer-block block-title-filled"' : 'class="beamer-block"',
      );
      expect(deck.frames[0]?.html).toContain("見出し");
    }
  });
});

describe("\\graphicspath と画像パスのマクロ(#192)", () => {
  const STY = `\\graphicspath{{templates/corp/assets/}}
\\newcommand{\\bgimage}{background}
\\usebackgroundtemplate{\\includegraphics[width=\\paperwidth]{\\bgimage}}
\\logo{\\includegraphics{logo.png}}
`;

  it("デッキ基準を先に、無ければ graphicspath の探索ディレクトリを順に試す", () => {
    const fs = fakeFs({ "images/bg.png": "", "bg.png": "", "other/bg.png": "", "x/only.jpg": "" });
    expect(resolveImagePath("bg.png", fs, ["images/"])).toBe("bg.png");
    expect(resolveImagePath("bg.png", fakeFs({ "images/bg.png": "" }), ["figs/", "images/"])).toBe(
      "images/bg.png",
    );
    expect(resolveImagePath("only", fs, ["./x"])).toBe("x/only.jpg");
    expect(resolveImagePath("missing.png", fs, ["images/"])).toBeNull();
    expect(imageExists("bg.png", fakeFs({ "images/bg.png": "" }), ["images/"])).toBe(true);
    // 探索ディレクトリでもデッキ配下の外は見えない(実 fs が .. を拒否する)。
    expect(resolveImagePath("bg.png", fakeFs({}), ["../outside/"])).toBeNull();
  });

  it("baseStyleOf は graphicspath とマクロを辿って実ファイルのパスにする", () => {
    const doc = parseDeck(deckWithExtra("\\usetheme{corp}"));
    const style = baseStyleOf(
      doc,
      fakeFs({
        "beamerthemecorp.sty": STY,
        "templates/corp/assets/background.png": "",
        "templates/corp/assets/logo.png": "",
      }),
    );
    expect(style.background).toEqual({ path: "templates/corp/assets/background.png" });
    expect(style.logo?.path).toBe("templates/corp/assets/logo.png");
  });

  it("preamble-extra 自身の graphicspath + 背景も解決する", () => {
    const doc = parseDeck(
      deckWithExtra("\\graphicspath{{images/}}\n\\usebackgroundtemplate\n{\\includegraphics{bg}}"),
    );
    expect(baseStyleOf(doc, fakeFs({ "images/bg.jpg": "" })).background).toEqual({
      path: "images/bg.jpg",
    });
  });

  it("templateStatuses は .sty の graphicspath を考慮して L023 の誤検出を避ける", () => {
    const doc = parseDeck(deckWithExtra("\\usetheme{corp}"));
    const present = fakeFs({
      "beamerthemecorp.sty": STY,
      "templates/corp/assets/background.png": "",
      "templates/corp/assets/logo.png": "",
    });
    expect(templateStatuses(doc, present)[0]?.missingImages).toEqual([]);
    const lacking = fakeFs({ "beamerthemecorp.sty": STY, "templates/corp/assets/logo.png": "" });
    expect(templateStatuses(doc, lacking)[0]?.missingImages).toEqual(["background"]);
  });
});
