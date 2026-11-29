/**
 * プレビュー全体を束ねるトップレベルコンポーネント。
 * ShellHost から deck 更新を購読し、previewReducer でナビ状態を管理して
 * SlideScroll(全フレームの縦一列表示)と現在フレームの step 操作を合成する。
 * deck.css は <style> として注入する。
 */

import type { RenderedDeck } from "@beamer-editor/renderer";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import type { ShellHost } from "../shell-host.js";
import { inspectPreviewLayout } from "./inspect-layout.js";
import { applyRawImages, RawImageStore } from "./raw-images.js";
import { type RevealRequest, SlideScroll } from "./SlideScroll.js";
import { type PreviewAction, type PreviewState, previewReducer } from "./state.js";
import { roundZoom, stepZoom, wheelDeltaPixels, wheelZoom, type ZoomState } from "./zoom.js";

const EMPTY_DECK: RenderedDeck = { title: "", frames: [], css: "" };
const INITIAL_STATE: PreviewState = { current: 0, step: 1 };

export function DeckPreview({
  host,
  layoutOverlayStep,
}: {
  host: ShellHost;
  /** CLI inspection mounts every card at a deterministic overlay. */
  layoutOverlayStep?: number;
}): JSX.Element {
  const [deck, setDeck] = useState<RenderedDeck>(EMPTY_DECK);
  // 表示中 deck の document version。jumpToSource に添えて古い版からのジャンプを検出させる。
  const [version, setVersion] = useState(Number.NEGATIVE_INFINITY);
  const [assetGeneration, setAssetGeneration] = useState(0);
  const latestLayoutVisibility = useRef({ visible: true });
  const [layoutVisibility, setLayoutVisibility] = useState(latestLayoutVisibility.current);
  const [layoutRetry, setLayoutRetry] = useState(0);
  const [editableFrameIndexes, setEditableFrameIndexes] = useState<number[]>([]);
  const [restoredNav] = useState(() => host.loadNavState?.());
  // 生ブロックの部分コンパイル画像(#81)。ホストから届いた PDF を画像にして箱にはめ込む。
  const [rawImages] = useState(() => new RawImageStore(host.rasterizePdf?.bind(host)));
  const [rawImagesVersion, setRawImagesVersion] = useState(0);
  const [zoom, setZoom] = useState<ZoomState>(() => restoredNav?.zoom ?? "fit");
  const [fitScale, setFitScale] = useState(1);
  const fitScaleRef = useRef(fitScale);
  fitScaleRef.current = fitScale;
  const previewRef = useRef<HTMLElement>(null);
  const pendingWheelDelta = useRef(0);
  const wheelAnimationFrame = useRef<number | undefined>();

  // frameCount を reducer へ渡すため ref に写す（reducer の同一性を保つ）。
  const frameCountRef = useRef(0);
  frameCountRef.current = deck.frames.length;
  const [state, dispatch] = useReducer(
    (s: PreviewState, a: PreviewAction) => previewReducer(s, a, frameCountRef.current),
    INITIAL_STATE,
    // パネル再表示時は前回のナビ状態から復元する(範囲外は deckLoaded がクランプ)。
    (initial) => restoredNav ?? initial,
  );
  const currentRef = useRef(state.current);
  currentRef.current = state.current;

  // 指定フレームを表示領域の上端へスクロールさせる要求(◀▶・矢印キー・復元)。
  // クリックやスクロール追従による選択では出さない(見ている場所を動かさない)。
  const [reveal, setReveal] = useState<RevealRequest | undefined>();
  const revealToken = useRef(0);
  const reorderFocusRequestVersion = useRef<number | undefined>();
  const reorderFocusVersion = useRef<number | undefined>();
  const [reorderFocusFrame, setReorderFocusFrame] = useState<number | undefined>();
  const requestReveal = useCallback((index: number) => {
    revealToken.current += 1;
    setReveal({ index, token: revealToken.current });
  }, []);

  // ナビ状態を保存する(VS-7: current / step / zoom のみ。ソース本文や AST は保存しない)。
  // 倍率は内部では丸めずに持ち(小さな delta を積み重ねるため)、保存では 3 桁にする。
  const persistedZoom = zoom === "fit" ? zoom : roundZoom(zoom);
  useEffect(() => {
    host.saveNavState?.({ current: state.current, step: state.step, zoom: persistedZoom });
  }, [host, state.current, state.step, persistedZoom]);

  // 選択中のキャンバス要素(#148)。持ち主はここだけで、各フレームはこの値から枠を描く。
  // Delete / Cmd+C / Cmd+X の対象。キー操作から同期的に読めるよう ref にも写す。
  const [selection, setSelection] = useState<{ frameIndex: number; elementId: string } | null>(
    null,
  );
  const selectionRef = useRef(selection);
  const select = useCallback((next: { frameIndex: number; elementId: string } | null) => {
    selectionRef.current = next;
    setSelection(next);
  }, []);
  const handleSelectionChange = useCallback(
    (frameIndex: number, elementId: string | null) => {
      select(elementId === null ? null : { frameIndex, elementId });
    },
    [select],
  );
  // 矢印キーや見出しのクリックで別のフレームへ移ったら、前のフレームの選択を外す
  // (画面外の要素を Delete / Cmd+X の対象に残さない)。スクロールで上端のフレームが
  // 変わるだけでは外さない。選んだ箱が見えたまま選び直しになってしまうため。
  const leaveSelectionFor = useCallback(
    (frameIndex: number) => {
      const current = selectionRef.current;
      if (current && current.frameIndex !== frameIndex) select(null);
    },
    [select],
  );

  // ホストからの deck 更新を購読する。version は同期的に読めるよう ref にも写す。
  // 新しい deck では要素の番号が振り直されるので、同じ同期処理の中で選択も外す
  // (外れる前に Delete が届くと、古い番号が別の要素に当たる)。
  const versionRef = useRef(Number.NEGATIVE_INFINITY);
  useEffect(
    () =>
      host.subscribe((next, nextVersion, editable, nextGeneration) => {
        select(null);
        versionRef.current = nextVersion;
        const requestedVersion = reorderFocusRequestVersion.current;
        if (requestedVersion !== undefined) {
          if (nextVersion > requestedVersion) reorderFocusVersion.current = nextVersion;
          else if (nextVersion === requestedVersion) reorderFocusRequestVersion.current = undefined;
        }
        setDeck(next);
        setVersion(nextVersion);
        setAssetGeneration(nextGeneration ?? 0);
        setEditableFrameIndexes(editable ?? []);
      }),
    [host, select],
  );

  // ソース側(CodeLens・コマンド・カーソル追従)からの表示要求。表示中の版と違えば無視する
  // (古い版のフレーム番号で別のフレームへ動かない)。
  useEffect(
    () =>
      host.onRevealFrame?.((frameIndex, requestVersion) => {
        if (requestVersion !== versionRef.current) return;
        dispatch({ type: "goto", index: frameIndex });
        requestReveal(frameIndex);
        if (reorderFocusVersion.current === requestVersion) {
          reorderFocusRequestVersion.current = undefined;
          reorderFocusVersion.current = undefined;
          setReorderFocusFrame(frameIndex);
        }
      }),
    [host, requestReveal],
  );

  // deck が変わったら位置を保ったまま読み込み直す（編集中は現在フレームを維持）。
  // 初回(復元を含む)だけは現在フレームまでスクロールし、表示と現在フレームを揃える。
  const revealedInitial = useRef(false);
  useEffect(() => {
    dispatch({ type: "deckLoaded", frameCount: deck.frames.length, keepPosition: true });
    if (!revealedInitial.current && deck.frames.length > 0) {
      revealedInitial.current = true;
      requestReveal(Math.min(currentRef.current, deck.frames.length - 1));
    }
  }, [deck, requestReveal]);

  // deck.css（%% style 由来の CSS 変数）を <style> として注入・更新する。
  const styleRef = useRef<HTMLStyleElement | null>(null);
  useEffect(() => {
    if (!styleRef.current) {
      styleRef.current = document.createElement("style");
      document.head.append(styleRef.current);
    }
    styleRef.current.textContent = deck.css;
  }, [deck.css]);
  useEffect(
    () => () => {
      styleRef.current?.remove();
      styleRef.current = null;
    },
    [],
  );

  // アクティブフレームの変化をホストへ通知する。
  useEffect(() => {
    host.notifyActiveFrame(state.current);
  }, [host, state.current]);

  const frame = deck.frames[state.current];
  const handleFitScaleChange = useCallback((next: number) => {
    setFitScale((current) => (current === next ? current : next));
  }, []);

  // step を現在フレームの stepCount 内へ収める。復元 state が上限を超えていた場合の
  // ほか、文書編集で表示中フレームの stepCount が減った場合もここでクランプされる。
  useEffect(() => {
    if (frame && state.step > frame.stepCount) {
      dispatch({ type: "setStep", step: frame.stepCount });
    }
  }, [frame, state.step]);

  // wheel は React の passive 設定に依存せず native listener で扱う。高精度ホイールやピンチの
  // 多数のイベントは一描画フレーム分の delta に畳み、delta に比例して倍率を変える(#102)。
  // 通常スクロールは一切妨げない。
  useEffect(() => {
    const preview = previewRef.current;
    if (!preview) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      if (event.deltaY === 0) return;
      event.preventDefault();
      pendingWheelDelta.current += wheelDeltaPixels(event.deltaY, event.deltaMode);
      if (wheelAnimationFrame.current !== undefined) return;
      wheelAnimationFrame.current = requestAnimationFrame(() => {
        wheelAnimationFrame.current = undefined;
        const delta = pendingWheelDelta.current;
        pendingWheelDelta.current = 0;
        if (delta !== 0) setZoom((current) => wheelZoom(current, fitScaleRef.current, delta));
      });
    };
    preview.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      preview.removeEventListener("wheel", onWheel);
      if (wheelAnimationFrame.current !== undefined) {
        cancelAnimationFrame(wheelAnimationFrame.current);
        wheelAnimationFrame.current = undefined;
      }
    };
  }, []);

  /** フレーム移動(◀▶・矢印キー)。移動先を表示領域の上端へスクロールする。 */
  const move = (action: PreviewAction) => {
    const next = previewReducer(state, action, deck.frames.length);
    dispatch(action);
    if (next.current !== state.current) {
      leaveSelectionFor(next.current);
      requestReveal(next.current);
    }
  };
  const moveRef = useRef(move);
  moveRef.current = move;
  const hostRef = useRef(host);
  hostRef.current = host;

  useEffect(
    () => host.onRawBlockImage?.((key, result) => rawImages.receive(key, result)),
    [host, rawImages],
  );
  useEffect(() => host.onRawImagesCleared?.(() => rawImages.clear()), [host, rawImages]);
  useEffect(
    () => rawImages.subscribe(() => setRawImagesVersion((current) => current + 1)),
    [rawImages],
  );
  // renderer の HTML が差し替わるたび(deck 更新)と、画像が増えるたびにはめ込み直す。
  // 最新の描画に無い key の画像は捨てる。
  // biome-ignore lint/correctness/useExhaustiveDependencies: deck の更新で DOM が作り直されるので deck を依存に含める
  useEffect(() => {
    if (deck.rawBlocks) rawImages.retain(new Set(deck.rawBlocks.map((block) => block.key)));
    const preview = previewRef.current;
    if (preview) {
      const openPdf = host.openPdfForFrame;
      applyRawImages(
        preview,
        rawImages,
        openPdf ? (frameIndex) => openPdf(frameIndex, version) : undefined,
      );
    }
  }, [deck, host.openPdfForFrame, rawImages, rawImagesVersion, version]);

  useEffect(
    () =>
      host.onLayoutVisibilityChanged?.((visible) => {
        if (visible === latestLayoutVisibility.current.visible) return;
        const visibility = { visible };
        latestLayoutVisibility.current = visibility;
        setLayoutVisibility(visibility);
      }),
    [host],
  );

  // Inspect after the Stage effects and fragment replacement have changed the DOM.
  // biome-ignore lint/correctness/useExhaustiveDependencies: overlay, scale and fragments change rendered rectangles.
  useEffect(() => {
    const preview = previewRef.current;
    if (!preview || !layoutVisibility.visible || !host.layoutChecked || !Number.isFinite(version))
      return;
    let cancelled = false;
    // A hide/show can occur before React commits the next effect.
    const canReport = () =>
      !cancelled &&
      latestLayoutVisibility.current === layoutVisibility &&
      !preview.closest("[hidden]");
    const paint = requestAnimationFrame(() => {
      if (!canReport()) return;
      const retryAfterImage = () => {
        if (canReport()) setLayoutRetry((retry) => retry + 1);
      };
      void inspectPreviewLayout(preview, deck, retryAfterImage).then(
        ({ findings, imagesPending }) => {
          if (canReport()) host.layoutChecked?.(version, assetGeneration, findings, !imagesPending);
        },
        () => {
          // A hidden or replaced webview will be inspected again on its next render.
        },
      );
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(paint);
    };
  }, [
    host,
    deck,
    version,
    assetGeneration,
    layoutVisibility,
    layoutRetry,
    rawImagesVersion,
    state.step,
    state.current,
    fitScale,
    zoom,
  ]);

  // Webview が開かれた直後にも動くよう、フォーカスを強制せず ownerDocument で扱う。
  // プレビュー内か document 自身に発生したキーだけを受け、他の UI の入力を奪わない。
  useEffect(() => {
    const preview = previewRef.current;
    const ownerDocument = preview?.ownerDocument;
    if (!preview || !ownerDocument) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const target = event.target;
      if (
        !(target instanceof Node) ||
        (!preview.contains(target) &&
          target !== ownerDocument.body &&
          target !== ownerDocument.documentElement)
      ) {
        return;
      }
      if ((event.ctrlKey || event.metaKey) && !event.altKey) {
        // Cmd/Ctrl+Z はソース文書の取り消し(Shift 付き、または Ctrl+Y はやり直し)。#103
        // ドラッグや自由配置の編集はソースへの WorkspaceEdit なので、プレビューにいるまま戻せる。
        const key = event.key.toLowerCase();
        if ((key === "z" || key === "y") && hostRef.current.undoRedo) {
          event.preventDefault();
          hostRef.current.undoRedo(key === "y" || event.shiftKey ? "redo" : "undo");
          return;
        }
        // 選択中のキャンバス要素の Cmd/Ctrl+C(コピー)/ +X(切り取り)、表示中フレームへの +V(貼り付け)。#148
        if (!event.shiftKey) {
          const selection = selectionRef.current;
          // 本文をドラッグ選択しているときは、ブラウザ既定の文字コピーに譲る。
          const textSelection = ownerDocument.getSelection();
          const copyingText = textSelection !== null && !textSelection.isCollapsed;
          if (
            (key === "c" || key === "x") &&
            selection &&
            !copyingText &&
            hostRef.current.copyCanvasElement
          ) {
            event.preventDefault();
            hostRef.current.copyCanvasElement(
              selection.frameIndex,
              selection.elementId,
              versionRef.current,
              key === "x",
            );
            return;
          }
          if (key === "v" && hostRef.current.pasteCanvasElements) {
            event.preventDefault();
            hostRef.current.pasteCanvasElements(currentRef.current, versionRef.current);
            return;
          }
        }
        if (event.key === "+" || event.key === "=") {
          event.preventDefault();
          setZoom((current) => stepZoom(current, fitScaleRef.current, 1));
        } else if (event.key === "-") {
          event.preventDefault();
          setZoom((current) => stepZoom(current, fitScaleRef.current, -1));
        } else if (event.key === "0") {
          event.preventDefault();
          setZoom("fit");
        }
        return;
      }
      // 選択中のキャンバス要素を Delete / Backspace で取り除く(#148)。文字入力のある部品では奪わない。
      if ((event.key === "Delete" || event.key === "Backspace") && !event.altKey) {
        const selection = selectionRef.current;
        if (
          selection &&
          hostRef.current.deleteCanvasElement &&
          !(
            target instanceof HTMLInputElement ||
            target instanceof HTMLSelectElement ||
            target instanceof HTMLTextAreaElement
          )
        ) {
          event.preventDefault();
          hostRef.current.deleteCanvasElement(
            selection.frameIndex,
            selection.elementId,
            versionRef.current,
          );
        }
        return;
      }
      // range の未修飾左右キーは値変更へ委ね、フレーム移動に使わない。
      if (
        (event.key === "ArrowLeft" || event.key === "ArrowRight") &&
        target instanceof HTMLInputElement &&
        target.type === "range"
      ) {
        return;
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        moveRef.current({ type: "prev" });
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        moveRef.current({ type: "next" });
      }
    };
    ownerDocument.addEventListener("keydown", handleKeyDown);
    return () => ownerDocument.removeEventListener("keydown", handleKeyDown);
  }, []);

  return (
    <section className="beamer-preview" ref={previewRef} aria-label="Beamer スライドプレビュー">
      <SlideScroll
        frames={deck.frames}
        current={state.current}
        step={state.step}
        {...(layoutOverlayStep === undefined ? {} : { layoutOverlayStep })}
        zoom={zoom}
        version={version}
        reveal={reveal}
        onSelect={(i) => {
          // 別フレームの箱を押したときは、選択が先にそのフレームへ移っているので外れない。
          leaveSelectionFor(i);
          dispatch({ type: "goto", index: i });
        }}
        onJump={(i) => host.jumpToSource(i, version)}
        onEditSlide={
          host.editSlide
            ? (action, i) => {
                reorderFocusRequestVersion.current = version;
                host.editSlide?.(action, i, version);
              }
            : undefined
        }
        editableFrameIndexes={editableFrameIndexes}
        focusFrame={reorderFocusFrame}
        onFocusFrameHandled={() => setReorderFocusFrame(undefined)}
        onScrollActive={(i) => dispatch({ type: "goto", index: i })}
        onSetCanvasFontSize={
          host.setCanvasFontSize
            ? (frameIndex, elementId, size) =>
                host.setCanvasFontSize?.(frameIndex, elementId, version, size)
            : undefined
        }
        onResizeCanvasElement={
          host.resizeCanvasElement
            ? (frameIndex, elementId, width) =>
                host.resizeCanvasElement?.(frameIndex, elementId, version, width)
            : undefined
        }
        onMoveCanvasElement={(frameIndex, elementId, x, y) =>
          host.moveCanvasElement?.(frameIndex, elementId, version, x, y)
        }
        onDetachToCanvas={
          host.detachToCanvas
            ? (frameIndex, request) => {
                host.detachToCanvas?.(frameIndex, version, request.sourceSpan, request.rect);
              }
            : undefined
        }
        selection={selection}
        onSelectionChange={handleSelectionChange}
        onFitScaleChange={handleFitScaleChange}
      />
      <div className="preview-status" aria-live="polite" aria-atomic="true">
        フレーム {deck.frames.length === 0 ? 0 : state.current + 1} / {deck.frames.length}
      </div>
      {frame && frame.stepCount > 1 ? (
        <div className="step-control">
          <label>
            step{" "}
            <input
              type="range"
              min={1}
              max={frame.stepCount}
              value={state.step}
              aria-label={`オーバーレイ step（${frame.stepCount} 段階）`}
              onChange={(event) => dispatch({ type: "setStep", step: Number(event.target.value) })}
            />
          </label>
          <span className="step-indicator">
            {state.step}/{frame.stepCount}
          </span>
        </div>
      ) : null}
    </section>
  );
}
