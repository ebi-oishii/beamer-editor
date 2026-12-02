import type { RenderedDeck } from "@beamer-editor/renderer";
import { mountPreview } from "@beamer-editor/ui";
import "katex/dist/katex.min.css";

const deck = JSON.parse(
  document.getElementById("deck-input")?.textContent ?? "null",
) as RenderedDeck;
const root = document.getElementById("app");
if (!root || !deck) throw new Error("Preview input missing");

const result = document.createElement("pre");
result.id = "layout-result";
result.hidden = true;
document.body.append(result);
const keepMounted = document.getElementById("capture-request") !== null;

if (keepMounted) {
  Object.assign(globalThis, {
    async deckCaptureClip(index: number) {
      const card = root.querySelectorAll(".slide-card")[index];
      const slide = card?.querySelector(".slide-scale > .slide");
      if (!slide) return null;
      card?.scrollIntoView({ block: "center", behavior: "instant" });
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      const { x, y, width, height } = slide.getBoundingClientRect();
      return { x, y, width, height };
    },
  });
}

const dispose = mountPreview(
  root,
  {
    subscribe(listener) {
      listener(deck, 0);
      return () => {};
    },
    jumpToSource() {},
    notifyActiveFrame() {},
    moveCanvasElement() {},
    layoutChecked(_version, _assets, findings, complete = true) {
      result.textContent = JSON.stringify({ complete, findings });
      if (complete && !keepMounted) {
        dispose();
        document.body.replaceChildren(result);
      }
    },
  },
  { layoutOverlayStep: 1 },
);
