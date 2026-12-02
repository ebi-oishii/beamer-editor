import { spawnSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { exportHtml, type HtmlExportError } from "../src/index.js";

const dirs: string[] = [];
async function fixture(source: string) {
  const dir = await mkdtemp(join(tmpdir(), "deck-html-"));
  dirs.push(dir);
  const input = join(dir, "talk.slide.tex");
  await writeFile(input, source);
  return { dir, input };
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const deck = (body: string) =>
  `\\documentclass{beamer}\n\\begin{document}\n${body}\n\\end{document}`;
describe("exportHtml", () => {
  it("writes a direct-open snapshot and rejects an existing destination", async () => {
    const { dir, input } = await fixture(deck("\\begin{frame}{Hi}text\\end{frame}"));
    const result = await exportHtml({ inputPath: input });
    expect(result.indexPath).toBe(join(dir, "talk-html", "index.html"));
    const html = await readFile(result.indexPath, "utf8");
    expect(html).toContain("script-src 'self'");
    expect(html).toContain("style-src-attr 'unsafe-inline'");
    expect(html).toContain("katex/katex.min.css");
    expect(html).toContain("viewer.js");
    expect(await readFile(join(dir, "talk-html", "deck.css"), "utf8")).toBeDefined();
    expect(await readFile(join(dir, "talk-html", "katex", "katex.min.css"), "utf8")).toContain(
      ".katex",
    );
    const katexCss = await readFile(join(dir, "talk-html", "katex", "katex.min.css"), "utf8");
    expect(katexCss).not.toContain('.woff)format("woff")');
    expect(katexCss).not.toMatch(/\.(?:woff|ttf)\)format\("(?:woff|truetype)"\)/);
    expect(
      (await readdir(join(dir, "talk-html", "katex", "fonts"))).every((font) =>
        font.endsWith(".woff2"),
      ),
    ).toBe(true);
    const copiedFonts = new Set(await readdir(join(dir, "talk-html", "katex", "fonts")));
    for (const match of katexCss.matchAll(/url\(([^)]+)\)/g)) {
      const url = (match[1] ?? "").trim().replace(/^["']|["']$/g, "");
      expect(url).toMatch(/^fonts\/[^/]+\.woff2$/);
      expect(copiedFonts.has(basename(url))).toBe(true);
    }
    await expect(exportHtml({ inputPath: input })).rejects.toMatchObject({
      code: "E_OUTPUT_EXISTS",
    } satisfies Partial<HtmlExportError>);
  });
  it("replaces an existing directory only with --overwrite and removes stale assets", async () => {
    const { dir, input } = await fixture(deck("\\begin{frame}{Hi}text\\end{frame}"));
    const output = join(dir, "published");
    await mkdir(output);
    await writeFile(join(output, "stale.txt"), "stale");
    await expect(exportHtml({ inputPath: input, outputPath: output })).rejects.toMatchObject({
      code: "E_OUTPUT_EXISTS",
    });
    const result = await exportHtml({ inputPath: input, outputPath: output, overwrite: true });
    await expect(readFile(result.indexPath, "utf8")).resolves.toContain("viewer.js");
    await expect(lstat(join(output, "stale.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(join(dir, ".published.lock"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      exportHtml({ inputPath: input, outputPath: output, overwrite: true }),
    ).resolves.toMatchObject({ outputPath: output });
    await expect(lstat(join(dir, ".published.lock"))).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("refuses to replace an output directory that contains the input", async () => {
    const { dir, input } = await fixture(deck("\\begin{frame}{Hi}text\\end{frame}"));
    await expect(
      exportHtml({ inputPath: input, outputPath: dir, overwrite: true }),
    ).rejects.toMatchObject({ code: "E_OUTPUT_EXISTS" });
    await expect(readFile(input, "utf8")).resolves.toContain("\\begin{document}");
  });
  it("accepts an input symlink to a regular TeX file", async () => {
    const { dir, input } = await fixture(deck("\\begin{frame}{Hi}text\\end{frame}"));
    const linked = join(dir, "linked.slide.tex");
    await symlink(input, linked);
    await expect(exportHtml({ inputPath: linked })).resolves.toMatchObject({ format: "html" });
  });
  it("expands macros and preserves preview style CSS", async () => {
    const { input } = await fixture(
      `%% macros:begin\n\\newcommand{\\word}{expanded}\n%% macros:end\n%% style:begin\n\\deckcolor{structure}{112233}\n%% style:end\n${deck("\\begin{frame}{Hi}\\word\\end{frame}")}`,
    );
    const result = await exportHtml({ inputPath: input });
    expect(await readFile(result.indexPath, "utf8")).toContain("expanded");
    expect(await readFile(join(result.outputPath, "deck.css"), "utf8")).toContain("112233");
  });
  it("rejects traversal assets before creating output", async () => {
    const { dir, input } = await fixture(
      deck("\\begin{frame}\\includegraphics{../outside.png}\\end{frame}"),
    );
    await expect(exportHtml({ inputPath: input })).rejects.toMatchObject({ code: "E_ASSET" });
    await expect(readFile(join(dir, "talk-html", "index.html"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
  it("rejects an empty deck and an already-cancelled request without output", async () => {
    const empty = await fixture(deck(""));
    await expect(exportHtml({ inputPath: empty.input })).rejects.toMatchObject({ code: "E_INPUT" });
    const normal = await fixture(deck("\\begin{frame}{x}x\\end{frame}"));
    const abort = new AbortController();
    abort.abort();
    await expect(
      exportHtml({ inputPath: normal.input, signal: abort.signal }),
    ).rejects.toMatchObject({ code: "E_CANCELLED" });
  });

  it("copies and deduplicates local raster images while preserving remote and data URLs", async () => {
    const { dir, input } = await fixture(
      deck(`\\begin{frame}
\\includegraphics{assets/a&b.png}
\\includegraphics{assets/c.jpg}
\\includegraphics{https://example.com/remote.png}
\\includegraphics{data:image/png;base64,AAAA}
\\end{frame}`),
    );
    await mkdir(join(dir, "assets"));
    const bytes = Uint8Array.from([137, 80, 78, 71, 1, 2, 3]);
    await writeFile(join(dir, "assets", "a&b.png"), bytes);
    await writeFile(join(dir, "assets", "c.jpg"), bytes);
    const result = await exportHtml({ inputPath: input });
    const html = await readFile(result.indexPath, "utf8");
    const copied = await readdir(join(result.outputPath, "assets"));
    expect(copied).toHaveLength(1);
    expect(html).toContain(`assets/${copied[0]}`);
    expect(html).toContain("https://example.com/remote.png");
    expect(html).toContain("data:image/png;base64,AAAA");
    expect(html).not.toContain("assets/a&amp;b.png");
  });

  it("decodes the complete renderer entity set in local image filenames", async () => {
    const { dir, input } = await fixture(
      deck('\\begin{frame}\\includegraphics{assets/a"b>c.png}\\end{frame}'),
    );
    await mkdir(join(dir, "assets"));
    await writeFile(join(dir, "assets", 'a"b>c.png'), "image");
    const result = await exportHtml({ inputPath: input });
    const html = await readFile(result.indexPath, "utf8");
    expect(html).not.toContain("a&quot;b&gt;c.png");
    expect(await readdir(join(result.outputPath, "assets"))).toHaveLength(1);
  });

  it("keeps PDF images as placeholders without copying the source PDF", async () => {
    const { dir, input } = await fixture(
      deck("\\begin{frame}\\includegraphics{assets/chart.pdf}\\end{frame}"),
    );
    await mkdir(join(dir, "assets"));
    await writeFile(join(dir, "assets", "chart.pdf"), "%PDF-1.7");
    const result = await exportHtml({ inputPath: input });
    const html = await readFile(result.indexPath, "utf8");
    expect(html).toContain("image-placeholder");
    await expect(readdir(join(result.outputPath, "assets"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(result.placeholders).toEqual([
      { path: "assets/chart.pdf", reason: "unsupported-format", frames: [1] },
    ]);
  });

  it("lists placeholder images once each, in source order, with their frame ordinals", async () => {
    const { dir, input } = await fixture(
      deck(`\\begin{frame}\\includegraphics{assets/ok.png}\\end{frame}
\\begin{frame}
\\includegraphics{assets/missing.png}
\\begin{deckcanvas}
\\deckimage[x=0.1,y=0.1,w=0.3]{assets/chart.pdf}
\\deckimage[x=0.5,y=0.1,w=0.3]{assets/chart.pdf}
\\end{deckcanvas}
\\end{frame}
\\begin{frame}\\includegraphics{}\\includegraphics{assets/chart.pdf}\\end{frame}`),
    );
    await mkdir(join(dir, "assets"));
    await writeFile(join(dir, "assets", "ok.png"), "image");
    await writeFile(join(dir, "assets", "chart.pdf"), "%PDF-1.7");
    const result = await exportHtml({ inputPath: input });
    expect(result.placeholders).toEqual([
      { path: "assets/missing.png", reason: "missing", frames: [2] },
      { path: "assets/chart.pdf", reason: "unsupported-format", frames: [2, 3] },
      { path: "", reason: "missing", frames: [3] },
    ]);
  });

  it("reports no placeholders when every local image is copied", async () => {
    const { dir, input } = await fixture(
      deck("\\begin{frame}\\includegraphics{assets/ok.jpg}\\end{frame}"),
    );
    await mkdir(join(dir, "assets"));
    await writeFile(join(dir, "assets", "ok.jpg"), "image");
    expect((await exportHtml({ inputPath: input })).placeholders).toEqual([]);
  });

  it("falls back for missing rasters and rejects symlinks escaping the deck", async () => {
    const missing = await fixture(
      deck("\\begin{frame}\\includegraphics{assets/missing.png}\\end{frame}"),
    );
    const missingResult = await exportHtml({ inputPath: missing.input });
    expect(await readFile(missingResult.indexPath, "utf8")).toContain("image-placeholder");

    const escaped = await fixture(
      deck("\\begin{frame}\\includegraphics{assets/outside.png}\\end{frame}"),
    );
    const outside = await mkdtemp(join(tmpdir(), "deck-html-outside-"));
    dirs.push(outside);
    await writeFile(join(outside, "outside.png"), "outside");
    await mkdir(join(escaped.dir, "assets"));
    await symlink(join(outside, "outside.png"), join(escaped.dir, "assets", "outside.png"));
    await expect(exportHtml({ inputPath: escaped.input })).rejects.toMatchObject({
      code: "E_ASSET",
    });
    await expect(lstat(join(escaped.dir, "talk-html"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects unsupported and non-file image symlinks escaping the deck", async () => {
    const outside = await mkdtemp(join(tmpdir(), "deck-html-outside-"));
    dirs.push(outside);
    await writeFile(join(outside, "image.gif"), "outside");
    for (const [name, target] of [
      ["directory.png", outside],
      ["image.gif", join(outside, "image.gif")],
    ] as const) {
      const escaped = await fixture(
        deck(`\\begin{frame}\\includegraphics{assets/${name}}\\end{frame}`),
      );
      await mkdir(join(escaped.dir, "assets"));
      await symlink(target, join(escaped.dir, "assets", name));
      await expect(exportHtml({ inputPath: escaped.input })).rejects.toMatchObject({
        code: "E_ASSET",
      });
    }
  });

  it("replaces only unsupported images while preserving image attributes", async () => {
    const { dir, input } = await fixture(
      deck(
        "\\begin{frame}\\includegraphics[width=0.4\\textwidth]{assets/ok.png}\\pause \\includegraphics[width=0.3\\textwidth]{assets/unsupported.gif}\\end{frame}",
      ),
    );
    await mkdir(join(dir, "assets"));
    await writeFile(join(dir, "assets", "ok.png"), "png");
    await writeFile(join(dir, "assets", "unsupported.gif"), "gif");
    const result = await exportHtml({ inputPath: input });
    const html = await readFile(result.indexPath, "utf8");
    expect(html).toContain("image-placeholder placeholder");
    expect(html).toContain("data-min=");
    expect(html).toContain("width:30.0%;aspect-ratio:4 / 3");
    expect(html).toContain("assets/");
    expect(html).not.toContain('unsupported.gif" style');
  });

  it("sizes placeholders like renderer PDF placeholders and tolerates an empty image path", async () => {
    const { input } = await fixture(
      deck(
        "\\begin{frame}\\includegraphics{assets/missing.png}\\end{frame}\n\\begin{frame}\\includegraphics{}\\end{frame}",
      ),
    );
    const result = await exportHtml({ inputPath: input });
    const html = await readFile(result.indexPath, "utf8");
    expect(html.match(/style=\\"width:60\.0%;aspect-ratio:4 \/ 3\\"/g)).toHaveLength(2);
    expect(html).toContain("(画像パス未指定)");
  });

  it("recovers a lock left by a dead process and names a live lock in the error", async () => {
    const { dir, input } = await fixture(deck("\\begin{frame}x\\end{frame}"));
    const lock = join(dir, ".talk-html.lock");
    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], {
      encoding: "utf8",
    });
    await writeFile(lock, JSON.stringify({ pid: Number(dead.stdout), host: hostname() }));
    await expect(exportHtml({ inputPath: input })).resolves.toMatchObject({ format: "html" });
    await expect(lstat(lock)).rejects.toMatchObject({ code: "ENOENT" });

    await rm(join(dir, "talk-html"), { recursive: true });
    for (const content of [JSON.stringify({ pid: process.pid, host: hostname() }), "manual"]) {
      await writeFile(lock, content);
      await expect(exportHtml({ inputPath: input })).rejects.toMatchObject({
        code: "E_OUTPUT_EXISTS",
        message: expect.stringContaining(lock),
      });
      await expect(readFile(lock, "utf8")).resolves.toBe(content);
    }
  });

  it("applies local template and preamble styles and snapshots template images", async () => {
    const { dir, input } = await fixture(`\\documentclass{beamer}
%% preamble-extra:begin
\\usepackage{templates/corp/beamerthemecorp}
\\setbeamercolor{alerted text}{fg=red}
\\setbeamercolor{block title}{fg=white,bg=corpblue!75!black}
%% preamble-extra:end
\\begin{document}
\\begin{frame}{Styled}\\begin{block}{Title}x\\end{block}\\end{frame}
\\end{document}`);
    await mkdir(join(dir, "templates", "corp", "assets"), { recursive: true });
    await writeFile(
      join(dir, "templates", "corp", "beamerthemecorp.sty"),
      `\\definecolor{corpblue}{HTML}{123456}
\\setbeamercolor{structure}{fg=corpblue}
\\logo{\\includegraphics{templates/corp/assets/logo.png}}
\\usebackgroundtemplate{\\includegraphics{templates/corp/assets/background}}`,
    );
    await writeFile(join(dir, "templates", "corp", "assets", "logo.png"), "logo");
    await writeFile(join(dir, "templates", "corp", "assets", "background.png"), "background");
    const result = await exportHtml({ inputPath: input });
    const css = await readFile(join(result.outputPath, "deck.css"), "utf8");
    const html = await readFile(result.indexPath, "utf8");
    expect(css).toContain("123456");
    expect(css).toContain("FF0000");
    expect(css).toContain("--deck-block-title-fg: #FFFFFF;");
    expect(css).toContain("--deck-block-title-bg: #0E2741;");
    expect(html).toContain("beamer-block block-title-filled");
    expect(html).not.toContain("templates/corp/assets/");
    expect(await readdir(join(result.outputPath, "assets"))).toHaveLength(2);
    expect(result.placeholders).toEqual([]);
  });

  it.each([
    {
      name: "preamble-extra redefines a theme color used by the theme block",
      theme: "\\definecolor{band}{HTML}{0000FF}\\setbeamercolor{block title}{fg=blue,bg=band}",
      extra: "\\definecolor{band}{HTML}{FFFF00}",
      fg: "#0000FF",
      bg: "#FFFF00",
    },
    {
      name: "a later definecolor wins over an earlier colorlet in the theme",
      theme: "\\colorlet{band}{blue}\\definecolor{band}{HTML}{FFFF00}",
      extra: "\\setbeamercolor{block title}{fg=blue,bg=band}",
      fg: "#0000FF",
      bg: "#FFFF00",
    },
    {
      name: "an unresolved block foreground uses black for a yellow band",
      theme: `\\definecolor{brandtext}{HTML}{000000}
\\setbeamercolor{block title}{fg=yellow}
\\setbeamercolor{block title}{fg=brandtext,bg=yellow}`,
      extra: "\\definecolor{brandtext}{cmyk}{0,0,0,1}",
      fg: "#000000",
      bg: "#FFFF00",
    },
    {
      name: "an unresolved block foreground uses white for a dark blue theme band",
      theme: "\\definecolor{band}{HTML}{3333B3}\\setbeamercolor{block title}{fg=white,bg=band}",
      extra: "\\definecolor{brandtext}{cmyk}{0,0,0,0}\\setbeamercolor{block title}{fg=brandtext}",
      fg: "#FFFFFF",
      bg: "#3333B3",
    },
  ])("$name", async ({ theme, extra, fg, bg }) => {
    const { dir, input } = await fixture(`\\documentclass{beamer}
%% preamble-extra:begin
\\usetheme{corporate}
${extra}
%% preamble-extra:end
\\begin{document}
\\begin{frame}{Styled}\\begin{block}{Title}x\\end{block}\\end{frame}
\\end{document}`);
    await writeFile(join(dir, "beamerthemecorporate.sty"), theme);

    const result = await exportHtml({ inputPath: input });
    const css = await readFile(join(result.outputPath, "deck.css"), "utf8");
    const html = await readFile(result.indexPath, "utf8");
    expect(css.match(/--deck-block-title-fg: ([^;]+);/)?.[1]).toBe(fg);
    expect(css).toContain(`--deck-block-title-bg: ${bg};`);
    expect(html).toContain("beamer-block block-title-filled");
  });

  it("lists template PDF logos and backgrounds that HTML cannot show", async () => {
    const { dir, input } = await fixture(`\\documentclass{beamer}
%% preamble-extra:begin
\\logo{\\includegraphics{assets/logo.pdf}}
\\usebackgroundtemplate{\\includegraphics{assets/background}}
%% preamble-extra:end
\\begin{document}
\\begin{frame}{One}x\\end{frame}
\\begin{frame}{Two}y\\end{frame}
\\end{document}`);
    await mkdir(join(dir, "assets"));
    await writeFile(join(dir, "assets", "logo.pdf"), "%PDF-1.7");
    await writeFile(join(dir, "assets", "background.pdf"), "%PDF-1.7");
    const result = await exportHtml({ inputPath: input });
    expect(result.placeholders).toEqual([
      { path: "assets/logo.pdf", reason: "unsupported-format", frames: [1, 2] },
      { path: "assets/background.pdf", reason: "unsupported-format", frames: [1, 2] },
    ]);
  });

  it("copies deckbackground images and graphicspath-resolved template backgrounds", async () => {
    const { dir, input } = await fixture(`\\documentclass{beamer}
%% style:begin
\\deckbackground{assets/all.png}
\\deckbackground[title]{assets/title.png}
%% style:end
%% preamble-extra:begin
\\graphicspath{{images/}}
%% preamble-extra:end
\\begin{document}
\\begin{frame}\\titlepage\\end{frame}
\\begin{frame}{Body}x\\end{frame}
\\end{document}`);
    await mkdir(join(dir, "assets"), { recursive: true });
    await writeFile(join(dir, "assets", "all.png"), "all");
    await writeFile(join(dir, "assets", "title.png"), "title");
    const result = await exportHtml({ inputPath: input });
    const html = await readFile(result.indexPath, "utf8");
    expect(html).not.toContain("assets/all.png");
    expect(html.match(/deck-background/g)).toHaveLength(2);
    expect(await readdir(join(result.outputPath, "assets"))).toHaveLength(2);
  });

  it("resolves a graphicspath background relative to the deck directory", async () => {
    const { dir, input } = await fixture(`\\documentclass{beamer}
%% preamble-extra:begin
\\graphicspath{{images/}}
\\usebackgroundtemplate{\\includegraphics{bg.png}}
%% preamble-extra:end
\\begin{document}
\\begin{frame}{Body}x\\end{frame}
\\end{document}`);
    await mkdir(join(dir, "images"), { recursive: true });
    await writeFile(join(dir, "images", "bg.png"), "bg");
    const result = await exportHtml({ inputPath: input });
    const html = await readFile(result.indexPath, "utf8");
    expect(html).toContain("deck-background");
    expect(html).not.toContain("image-placeholder");
    expect(await readdir(join(result.outputPath, "assets"))).toHaveLength(1);
  });

  it("escapes embedded JSON and emits shared overlay predicate data", async () => {
    const { input } = await fixture(
      deck(
        "\\begin{frame}{</script>\u2028}\\begin{block}<2-4,6->{B}visible\\end{block}\\pause later\\end{frame}",
      ),
    );
    const result = await exportHtml({ inputPath: input });
    const html = await readFile(result.indexPath, "utf8");
    const data = html.match(/<script id="deck-data"[^>]*>([\s\S]*?)<\/script>/)?.[1] ?? "";
    expect(data).not.toContain("</script>");
    expect(data).not.toContain("\u2028");
    expect(data).toContain("\\u003c");
    expect(data).toContain('data-overlay=\\"2-4,6-\\"');
    const viewer = await readFile(join(result.outputPath, "viewer.js"), "utf8");
    expect(viewer).toContain("dataset.overlay");
    expect(viewer).toContain("dataset.min");
    expect(viewer).toContain("#plus");
    expect(viewer).toContain("#minus");
    expect(viewer).toContain("#reset");
    expect(viewer).toContain("addEventListener('resize',fit)");
    expect(viewer).toContain("transform='scale('");
    expect(viewer).not.toContain("[data-min],[data-overlay]");
    expect(viewer.indexOf("[data-min]")).toBeLessThan(viewer.indexOf("[data-overlay]"));
  });

  it("maps prevalidation filesystem failures into the public error taxonomy", async () => {
    const { dir, input } = await fixture(deck("\\begin{frame}x\\end{frame}"));
    const blocker = join(dir, "blocker");
    await writeFile(blocker, "file");
    await expect(exportHtml({ inputPath: join(blocker, "talk.tex") })).rejects.toMatchObject({
      code: "E_INPUT",
    });
    await expect(
      exportHtml({ inputPath: input, outputPath: join(blocker, "output") }),
    ).rejects.toMatchObject({ code: "E_IO" });

    const assetDeck = await fixture(
      deck("\\begin{frame}\\includegraphics{assets/blocker/image.png}\\end{frame}"),
    );
    await mkdir(join(assetDeck.dir, "assets"));
    await writeFile(join(assetDeck.dir, "assets", "blocker"), "file");
    const assetResult = await exportHtml({ inputPath: assetDeck.input });
    expect(await readFile(assetResult.indexPath, "utf8")).toContain("image-placeholder");
  });

  it("preserves every kind of existing output and classifies concurrent reservation races", async () => {
    const { dir, input } = await fixture(deck("\\begin{frame}x\\end{frame}"));
    const file = join(dir, "existing-file");
    const folder = join(dir, "existing-folder");
    const broken = join(dir, "broken-link");
    await writeFile(file, "keep");
    await mkdir(folder);
    await writeFile(join(folder, "keep"), "keep");
    await symlink(join(dir, "does-not-exist"), broken);
    for (const outputPath of [file, folder, broken]) {
      await expect(exportHtml({ inputPath: input, outputPath })).rejects.toMatchObject({
        code: "E_OUTPUT_EXISTS",
      });
    }
    expect(await readFile(file, "utf8")).toBe("keep");
    expect(await readFile(join(folder, "keep"), "utf8")).toBe("keep");

    const race = join(dir, "race");
    const settled = await Promise.allSettled([
      exportHtml({ inputPath: input, outputPath: race }),
      exportHtml({ inputPath: input, outputPath: race }),
    ]);
    expect(settled.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = settled.find((result) => result.status === "rejected");
    expect(rejected).toMatchObject({ reason: { code: "E_OUTPUT_EXISTS" } });
    expect(await readFile(join(race, "index.html"), "utf8")).toContain("viewer.js");
  });

  it("keeps publication in the canonical parent and preserves paths created before publish", async () => {
    const { dir, input } = await fixture(deck("\\begin{frame}x\\end{frame}"));
    const firstParent = await mkdtemp(join(tmpdir(), "deck-html-parent-"));
    const secondParent = await mkdtemp(join(tmpdir(), "deck-html-parent-"));
    dirs.push(firstParent, secondParent);
    const parentLink = join(dir, "output-parent");
    await symlink(firstParent, parentLink);
    const canonical = await exportHtml({
      inputPath: input,
      outputPath: join(parentLink, "published"),
      beforePublish: async () => {
        await rm(parentLink);
        await symlink(secondParent, parentLink);
      },
    });
    // 結果は指定どおりのパスで返し、実体は差し替え前の親に公開する。
    expect(canonical.outputPath).toBe(join(parentLink, "published"));
    await expect(readFile(join(firstParent, "published", "index.html"), "utf8")).resolves.toContain(
      "viewer.js",
    );
    await expect(lstat(join(secondParent, "published"))).rejects.toMatchObject({ code: "ENOENT" });

    const raced = join(dir, "raced");
    await expect(
      exportHtml({
        inputPath: input,
        outputPath: raced,
        beforePublish: async () => {
          await mkdir(raced);
          await writeFile(join(raced, "foreign.txt"), "keep");
        },
      }),
    ).rejects.toMatchObject({ code: "E_OUTPUT_EXISTS" });
    await expect(readFile(join(raced, "foreign.txt"), "utf8")).resolves.toBe("keep");

    const replaced = join(dir, "replaced");
    await mkdir(replaced);
    await writeFile(join(replaced, "old.txt"), "old");
    await expect(
      exportHtml({
        inputPath: input,
        outputPath: replaced,
        overwrite: true,
        beforePublish: async () => {
          await rm(replaced, { recursive: true });
          await mkdir(replaced);
          await writeFile(join(replaced, "foreign.txt"), "keep");
        },
      }),
    ).rejects.toMatchObject({ code: "E_OUTPUT_EXISTS" });
    await expect(readFile(join(replaced, "foreign.txt"), "utf8")).resolves.toBe("keep");
  });

  it("removes only its staging directory when cancelled during generation", async () => {
    const { dir, input } = await fixture(deck("\\begin{frame}x\\end{frame}"));
    const outputPath = join(dir, "cancelled-output");
    const controller = new AbortController();
    const running = exportHtml({ inputPath: input, outputPath, signal: controller.signal });
    const rejected = expect(running).rejects.toMatchObject({ code: "E_CANCELLED" });
    for (let attempt = 0; attempt < 200; attempt++) {
      try {
        const entries = await readdir(dir);
        if (!entries.some((name) => name.startsWith(".cancelled-output.staging-")))
          throw new Error("staging がまだありません");
        controller.abort();
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
    await rejected;
    await expect(lstat(outputPath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
