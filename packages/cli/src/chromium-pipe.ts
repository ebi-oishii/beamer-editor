import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { type LayoutFinding, parseLayoutFindings } from "@beamer-editor/renderer";

export type BrowserLayout =
  | { status: "completed"; findings: LayoutFinding[]; capture?: CaptureResult }
  | { status: "unavailable"; message: string; findings?: LayoutFinding[] };

interface BrowserCapture {
  frame: number;
  file: string;
}

export type CaptureResult =
  | { status: "completed"; files: BrowserCapture[] }
  | { status: "unavailable"; files: []; message: string };

interface CaptureRequest {
  directory: string;
  frames: readonly number[];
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
  captureRequest?: CaptureRequest,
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
          const capture = captureRequest
            ? await captureFrames(send, sessionId, captureRequest)
            : undefined;
          await send("Browser.close").catch(() => undefined);
          return {
            status: "completed",
            findings: snapshot.findings,
            ...(capture ? { capture } : {}),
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

/** Save one readable PNG per mounted slide after layout has settled. */
async function captureFrames(
  send: <T>(method: string, params?: object, sessionId?: string) => Promise<T>,
  sessionId: string,
  { directory, frames }: CaptureRequest,
): Promise<CaptureResult> {
  if (frames.length === 0)
    return { status: "unavailable", files: [], message: "撮影できる frame がありません。" };
  let reserved: string | undefined;
  const captures: BrowserCapture[] = [];
  try {
    const output = join(await realpath(dirname(directory)), basename(directory));
    await mkdir(output);
    reserved = output;
    for (const [index, number] of frames.entries()) {
      const frame = await send<{
        result?: { value?: { x: number; y: number; width: number; height: number } };
      }>(
        "Runtime.evaluate",
        {
          expression: `globalThis.deckCaptureClip(${index})`,
          awaitPromise: true,
          returnByValue: true,
        },
        sessionId,
      );
      const clip = frame.result?.value;
      if (!clip || !(clip.width > 0 && clip.height > 0)) {
        throw new Error(`フレーム ${number} の撮影範囲を取得できませんでした。`);
      }
      const shot = await send<{ data?: string }>(
        "Page.captureScreenshot",
        { format: "png", captureBeyondViewport: true, clip: { ...clip, scale: 1 } },
        sessionId,
      );
      if (!shot.data) throw new Error(`フレーム ${number} の PNG を取得できませんでした。`);
      const file = `frame-${String(number).padStart(6, "0")}.png`;
      await writeFile(join(output, file), Buffer.from(shot.data, "base64"), { flag: "wx" });
      captures.push({ frame: number, file });
    }
    await writeFile(join(output, ".deck-preview-capture-complete"), "", { flag: "wx" });
    return { status: "completed", files: captures };
  } catch (error) {
    if (reserved) await rm(reserved, { recursive: true, force: true }).catch(() => undefined);
    return {
      status: "unavailable",
      files: [],
      message: error instanceof Error ? error.message : String(error),
    };
  }
}
