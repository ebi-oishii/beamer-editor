// @vitest-environment jsdom
import { renderEditingPreview, withEditableCanvasElements } from "@beamer-editor/renderer";
import { expect, it, vi } from "vitest";
import { inspectPreviewLayout } from "../src/preview/inspect-layout.js";

const source = String.raw`
\begin{document}
\begin{frame}[label=clean]\begin{deckcanvas}
\deckimage[x=.1,y=.2,w=.3]{normal.png}
\end{deckcanvas}\end{frame}
\begin{frame}[label=damaged]\includegraphics{damaged.png}\end{frame}
\begin{frame}[label=overflow]\begin{deckcanvas}
\deckimage[x=1.2,y=.2,w=.3]{normal.png}
\end{deckcanvas}\end{frame}
\begin{frame}[label=missing]\begin{deckcanvas}
\deckimage[x=.1,y=.2,w=.3]{normal.png}
\end{deckcanvas}\end{frame}
\begin{frame}[allowframebreaks]Paragraph\end{frame}
\end{document}`;

it.each([
  false,
  true,
])("retains findings from settled frames with a pending image (%s)", async (pending) => {
  const rendered = renderEditingPreview(source);
  const deck = withEditableCanvasElements(rendered.deck, rendered.expansionMap);
  const root = document.createElement("div");
  root.innerHTML = deck.frames
    .map(
      (frame, index) =>
        `<div class="slide-card" data-index="${index}"><div class="slide-scale">${frame.html}</div></div>`,
    )
    .join("");
  const box = (selector: string, left: number, top: number, width: number, height: number) => {
    for (const element of root.querySelectorAll(selector)) {
      const rect = new DOMRect(left, top, width, height);
      vi.spyOn(element, "getBoundingClientRect").mockReturnValue(rect);
      vi.spyOn(element, "getClientRects").mockReturnValue([rect] as unknown as DOMRectList);
    }
  };
  box(".slide, .canvas", 0, 0, 300, 200);
  box('[data-index="2"] .canvas-item', 360, 0, 100, 80);
  box('[data-index="4"] .slide-body > p', 0, 0, 300, 300);
  root.querySelector('[data-index="3"] .canvas-item')?.remove();
  for (const img of root.querySelectorAll("img")) {
    const bad = img.getAttribute("src") === "damaged.png";
    img.decode = bad
      ? vi.fn().mockRejectedValue(new Error("decode failed"))
      : vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(img, "naturalWidth", { value: bad ? 0 : 20 });
  }
  const slow = root.querySelector<HTMLImageElement>('[data-index="0"] img');
  if (pending && slow) slow.decode = () => new Promise<void>(() => {});
  if (pending) vi.useFakeTimers();
  try {
    const inspection = inspectPreviewLayout(root, deck);
    if (pending) await vi.advanceTimersByTimeAsync(5_000);
    const { findings, imagesPending } = await inspection;
    expect(imagesPending).toBe(pending);
    expect(findings).toEqual([
      {
        frame: 2,
        code: "B001",
        expandedSpan: expect.objectContaining({ start: expect.any(Number) }),
      },
      { frame: 3, code: "B002", elementId: "canvas-image-0" },
      { frame: 4, code: "B003", elementId: "canvas-image-0" },
    ]);
  } finally {
    if (pending) vi.useRealTimers();
  }
});

it.each([0.5, 1, 2])("measures logical overflow at scale %s", async (scale) => {
  const deck = renderEditingPreview(
    String.raw`\begin{document}\begin{frame}A\end{frame}\end{document}`,
  ).deck;
  const root = document.createElement("div");
  root.innerHTML =
    '<div class="slide-card"><div class="slide-scale"><div class="slide"><div class="slide-body"><p>Text</p></div></div></div></div>';
  const slide = root.querySelector<HTMLElement>(".slide");
  const paragraph = root.querySelector("p");
  if (!slide || !paragraph) throw new Error("Missing fixture");
  Object.defineProperty(slide, "offsetWidth", { value: 300 });
  Object.defineProperty(paragraph, "clientWidth", { value: 80 });
  Object.defineProperty(paragraph, "scrollWidth", { value: 82 });
  vi.spyOn(slide, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 300 * scale, 200 * scale),
  );
  const rects = vi.spyOn(paragraph, "getBoundingClientRect");
  const setRight = (right: number) => {
    const rect = new DOMRect(0, 0, right * scale, 10 * scale);
    rects.mockReturnValue(rect);
    vi.spyOn(paragraph, "getClientRects").mockReturnValue([rect] as unknown as DOMRectList);
  };
  setRight(301);
  expect((await inspectPreviewLayout(root, deck)).findings).toEqual([]);
  setRight(303);
  expect((await inspectPreviewLayout(root, deck)).findings).toEqual([{ frame: 1, code: "B002" }]);
});

it("keeps a slow image pending, then clears it when its decode succeeds", async () => {
  vi.useFakeTimers();
  const deck = renderEditingPreview(
    String.raw`\begin{document}\begin{frame}\includegraphics{slow.png}\end{frame}\end{document}`,
  ).deck;
  const root = document.createElement("div");
  root.innerHTML = `<div class="slide-card"><div class="slide-scale">${deck.frames[0]?.html}</div></div>`;
  const image = root.querySelector<HTMLImageElement>("img");
  if (!image) throw new Error("Missing image");
  let resolveDecode: (() => void) | undefined;
  image.decode = vi.fn(() => new Promise<void>((resolve) => (resolveDecode = resolve)));
  Object.defineProperty(image, "naturalWidth", { value: 20 });
  const settled = vi.fn();
  try {
    const first = inspectPreviewLayout(root, deck, settled);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await first).toEqual({ findings: [], imagesPending: true });
    expect(settled).not.toHaveBeenCalled();

    resolveDecode?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toHaveBeenCalledOnce();

    image.decode = vi.fn().mockResolvedValue(undefined);
    expect(await inspectPreviewLayout(root, deck)).toEqual({ findings: [], imagesPending: false });
  } finally {
    vi.useRealTimers();
  }
});
