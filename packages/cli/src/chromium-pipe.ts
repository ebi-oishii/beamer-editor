import { spawn } from "node:child_process";
import { once } from "node:events";
import type { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { type LayoutFinding, parseLayoutFindings } from "@beamer-editor/renderer";

export type BrowserLayout =
  | {
      status: "completed";
      findings: LayoutFinding[];
      images?: BrowserImage[];
      /** Layout completed. The optional visual capture did not. */
      captureError?: string;
    }
  | { status: "unavailable"; message: string; findings?: LayoutFinding[] };

export interface BrowserImage {
  frame: number;
  png: Uint8Array;
  width: number;
  height: number;
}

function parseSnapshot(text: string): { complete: boolean; findings: LayoutFinding[] } | undefined {
  if (text === "") return undefined;
  const snapshot: unknown = JSON.parse(text);
  if (
    typeof snapshot !== "object" ||
    snapshot === null ||
    !("complete" in snapshot) ||
    typeof snapshot.complete !== "boolean" ||
    !("findings" in snapshot)
  )
    return undefined;
  const findings = parseLayoutFindings(snapshot.findings);
  return findings ? { complete: snapshot.complete, findings } : undefined;
}

interface Reply {
  id?: number;
  result?: unknown;
  error?: { message?: string };
}

/** Start an isolated Chromium instance and wait for the editing UI's result. */
export async function chromiumLayoutResult(
  browser: string,
  cwd: string,
  profile: string,
  url: string,
  timeoutMs = 30_000,
  captureFrames: readonly number[] = [],
): Promise<BrowserLayout> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const child = spawn(
    browser,
    [
      "--headless=new",
      "--disable-background-networking",
      "--no-first-run",
      "--no-default-browser-check",
      "--window-size=1280,900",
      `--user-data-dir=${profile}`,
      "--remote-debugging-pipe",
      "about:blank",
    ],
    {
      cwd,
      stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
      signal: timeout,
      windowsHide: true,
    },
  );
  const commands = child.stdio[3] as Writable;
  const responses = child.stdio[4] as Readable;
  let failure: Error | undefined;
  let sequence = 0;
  let waitForReply: ((reply: Reply) => void) | undefined;
  const fail = (error: Error) => {
    failure = error;
    waitForReply?.({ error: { message: error.message } });
  };
  child.on("error", fail);
  const closed = once(child, "close").catch(() => []);
  child.on("close", () => fail(new Error("ブラウザーが表示検査の途中で終了しました。")));
  commands.on("error", fail);
  responses.on("error", fail);
  responses.setEncoding("utf8");
  let pending = "";
  responses.on("data", (chunk: string) => {
    pending += chunk;
    let boundary = pending.indexOf("\0");
    while (boundary >= 0) {
      const message = pending.slice(0, boundary);
      pending = pending.slice(boundary + 1);
      boundary = pending.indexOf("\0");
      try {
        const reply = JSON.parse(message) as Reply;
        if (reply.id === sequence) waitForReply?.(reply);
      } catch {
        fail(new Error("ブラウザーの表示検査結果を読み取れませんでした。"));
      }
    }
  });

  const send = async <T>(method: string, params?: object, sessionId?: string): Promise<T> => {
    if (failure) throw failure;
    const id = ++sequence;
    const reply = await new Promise<Reply>((resolve) => {
      waitForReply = resolve;
      commands.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    });
    waitForReply = undefined;
    if (reply.error) throw new Error(reply.error.message ?? method);
    return reply.result as T;
  };

  let findings: LayoutFinding[] | undefined;
  const unavailable = (message: string): BrowserLayout => ({
    status: "unavailable",
    message,
    ...(findings === undefined ? {} : { findings }),
  });
  const timedOut = () => unavailable("ブラウザーでの表示検査がタイムアウトしました。");

  try {
    const { targetId } = await send<{ targetId: string }>("Target.createTarget", { url });
    const { sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    while (!timeout.aborted) {
      const response = await send<{ result?: { value?: unknown } }>(
        "Runtime.evaluate",
        {
          expression: "document.getElementById('layout-result')?.textContent",
          returnByValue: true,
        },
        sessionId,
      ).catch((error: unknown) => {
        // Navigation can replace the empty document between attach and the first evaluation.
        if (failure) throw error;
        return undefined;
      });
      const result = response?.result?.value;
      const snapshot = typeof result === "string" ? parseSnapshot(result) : undefined;
      if (snapshot) {
        if (snapshot.complete) {
          const images: BrowserImage[] = [];
          let captureError: string | undefined;
          try {
            for (const frame of captureFrames) {
              const rect = await send<{ result?: { value?: unknown } }>(
                "Runtime.evaluate",
                {
                  expression: `(() => { const element = document.querySelector('.slide-card[data-index="${frame - 1}"] .slide-layout'); if (!element) return null; element.scrollIntoView(); const rect = element.getBoundingClientRect(); return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }; })()`,
                  returnByValue: true,
                },
                sessionId,
              );
              const value = rect.result?.value;
              if (
                typeof value !== "object" ||
                value === null ||
                !("width" in value) ||
                !("height" in value) ||
                typeof value.width !== "number" ||
                typeof value.height !== "number" ||
                value.width <= 0 ||
                value.height <= 0
              )
                throw new Error(`frame ${frame} の画像領域を取得できませんでした。`);
              const screenshot = await send<{ data?: string }>(
                "Page.captureScreenshot",
                {
                  format: "png",
                  captureBeyondViewport: false,
                  clip: { ...value, scale: 1 },
                },
                sessionId,
              );
              if (!screenshot.data)
                throw new Error(`frame ${frame} の画像を取得できませんでした。`);
              images.push({
                frame,
                png: Buffer.from(screenshot.data, "base64"),
                width: Math.round(value.width),
                height: Math.round(value.height),
              });
            }
          } catch (error) {
            captureError = error instanceof Error ? error.message : String(error);
          }
          await send("Browser.close").catch(() => undefined);
          return {
            status: "completed",
            findings: snapshot.findings,
            ...(images.length ? { images } : {}),
            ...(captureError ? { captureError } : {}),
          };
        }
        findings = snapshot.findings;
      }
      await delay(30, undefined, { signal: timeout });
    }
    return timedOut();
  } catch (error) {
    return timeout.aborted
      ? timedOut()
      : unavailable(error instanceof Error ? error.message : String(error));
  } finally {
    if (child.exitCode === null) child.kill();
    await Promise.race([closed, delay(1000)]);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}
