import type {
  LayoutCode,
  LayoutFinding,
  RenderedDeck,
  RenderedFrame,
} from "@beamer-editor/renderer";

const FONT_TIMEOUT_MS = 3000;
const IMAGE_TIMEOUT_MS = 5000;
const OVERFLOW_TOLERANCE = 2;

async function within<T>(promise: Promise<T>, milliseconds: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function location(
  element: Element,
): Pick<LayoutFinding, "elementId" | "expandedSpan" | "decoration"> {
  if (element.classList.contains("deck-logo")) return { decoration: "logo" };
  if (element.classList.contains("deck-background")) {
    return {
      decoration:
        element.getAttribute("data-layout-decoration") === "titleBackground"
          ? "titleBackground"
          : "background",
    };
  }
  const canvas = element.closest<HTMLElement>("[data-canvas-element-id]");
  const elementId = canvas?.dataset.canvasElementId;
  if (elementId !== undefined) return { elementId };
  const flow = element.closest<HTMLElement>("[data-source-start][data-source-end]");
  if (!flow) return {};
  return {
    expandedSpan: { start: Number(flow.dataset.sourceStart), end: Number(flow.dataset.sourceEnd) },
  };
}

function firstOverflow(slide: HTMLElement, frame: RenderedFrame): HTMLElement | undefined {
  if (frame.isRaw) return undefined;
  const slideBounds = slide.getBoundingClientRect();
  // getBoundingClientRect is post-transform. Compare in the slide's logical
  // coordinate system so fit/manual zoom cannot change B002.
  const logicalWidth = slide.offsetWidth;
  const scale = logicalWidth > 0 ? slideBounds.width / logicalWidth : 1;
  const candidates = slide.querySelectorAll<HTMLElement>(
    ".frametitle, .slide-body > :not(.canvas), [data-flow-block], .canvas-item",
  );
  return [...candidates].find((element) => {
    if (element.getClientRects().length === 0) return false;
    const canvas = element.closest<HTMLElement>(".canvas");
    const bounds = canvas?.getBoundingClientRect() ?? slideBounds;
    const rect = element.getBoundingClientRect();
    const dx = OVERFLOW_TOLERANCE * scale;
    const horizontalScroll =
      element.clientWidth > 0 && element.scrollWidth > element.clientWidth + OVERFLOW_TOLERANCE;
    if (rect.left < bounds.left - dx || rect.right > bounds.right + dx || horizontalScroll)
      return true;
    if (frame.allowFrameBreaks && !canvas) return false;
    const verticalScroll =
      element.clientHeight > 0 && element.scrollHeight > element.clientHeight + OVERFLOW_TOLERANCE;
    return rect.top < bounds.top - dx || rect.bottom > bounds.bottom + dx || verticalScroll;
  });
}

async function imageFailure(
  image: HTMLImageElement,
  onLateImageSettled: (() => void) | undefined,
): Promise<{ failed: boolean; pending: boolean }> {
  const decoded = image.decode().then(
    () => image.naturalWidth === 0,
    () => true,
  );
  const pending = Symbol("pending");
  const result = await within<boolean | typeof pending>(decoded, IMAGE_TIMEOUT_MS, pending);
  if (result !== pending) return { failed: result, pending: false };
  void decoded.then(onLateImageSettled, onLateImageSettled);
  // A timeout means the browser has not decided yet. A later inspection
  // reports B001 if decoding ultimately rejects or yields no pixels.
  return { failed: false, pending: true };
}

export type LayoutInspection = { findings: LayoutFinding[]; imagesPending: boolean };

/** Inspect the mounted editing UI after font layout and image decoding. */
export async function inspectPreviewLayout(
  root: HTMLElement,
  deck: RenderedDeck,
  onLateImageSettled?: () => void,
): Promise<LayoutInspection> {
  const fonts = root.ownerDocument.fonts;
  if (fonts)
    await within(
      fonts.ready.then(() => undefined),
      FONT_TIMEOUT_MS,
      undefined,
    );
  const cards = [...root.querySelectorAll<HTMLElement>(".slide-card")];
  const results = await Promise.all(
    deck.frames.map(async (frame, index) => {
      const slide = cards[index]?.querySelector<HTMLElement>(".slide-scale > .slide");
      const finding = (
        code: LayoutCode,
        loc: Pick<LayoutFinding, "elementId" | "expandedSpan" | "decoration"> = {},
      ): LayoutFinding => ({ code, frame: frame.index, ...loc });
      if (!slide) return { findings: [finding("B003")], imagesPending: false };
      const images = [...slide.querySelectorAll("img")];
      const imageFailures = await Promise.all(
        images.map((image) => imageFailure(image, onLateImageSettled)),
      );
      const items = new Set(
        [...slide.querySelectorAll<HTMLElement>("[data-canvas-element-id]")].map(
          (element) => element.dataset.canvasElementId,
        ),
      );
      const imagesPending = imageFailures.some(({ pending }) => pending);
      const overflow = imagesPending ? undefined : firstOverflow(slide, frame);
      return {
        findings: [
          ...images.flatMap((image, i) =>
            imageFailures[i]?.failed ? [finding("B001", location(image))] : [],
          ),
          ...(overflow ? [finding("B002", location(overflow))] : []),
          ...(frame.canvasElements ?? []).flatMap((element) =>
            element.editable && !items.has(element.id)
              ? [finding("B003", { elementId: element.id })]
              : [],
          ),
        ],
        imagesPending,
      };
    }),
  );
  return {
    findings: results.flatMap(({ findings }) => findings),
    imagesPending: results.some(({ imagesPending }) => imagesPending),
  };
}
