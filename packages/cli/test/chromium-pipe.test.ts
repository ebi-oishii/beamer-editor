import { type SpawnOptions, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { expect, it, vi } from "vitest";
import { chromiumLayoutResult } from "../src/chromium-pipe.ts";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

const brokenImage = { code: "B001", frame: 2 };

function browserReports(complete: boolean, missingClip?: number) {
  vi.mocked(spawn).mockImplementationOnce((_command, _args, options?: SpawnOptions) => {
    const responses = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      exitCode: null as number | null,
      signalCode: null,
      stdio: [] as (Writable | PassThrough | null)[],
      kill() {
        child.exitCode = 0;
        child.emit("close");
        return true;
      },
    });
    const commands = new Writable({
      write(chunk, _encoding, done) {
        const { id, method, params } = JSON.parse(String(chunk).slice(0, -1));
        let result: unknown = { targetId: "target", sessionId: "session" };
        if (method === "Runtime.evaluate") {
          const capture = /^globalThis\.deckCaptureClip\((\d+)\)$/.exec(params.expression);
          const value = capture
            ? Number(capture[1]) === missingClip
              ? null
              : { x: 2, y: 3, width: 960, height: 540 }
            : JSON.stringify({ complete, findings: [brokenImage] });
          result = { result: { value } };
        } else if (method === "Page.captureScreenshot") {
          result = { data: Buffer.from("png bytes").toString("base64") };
        }
        responses.write(`${JSON.stringify({ id, result })}\0`);
        done();
      },
    });
    child.stdio = [null, null, null, commands, responses];
    options?.signal?.addEventListener(
      "abort",
      () => {
        child.emit("error", new Error("aborted"));
        child.kill();
      },
      { once: true },
    );
    return child as unknown as ReturnType<typeof spawn>;
  });
}

it("keeps the confirmed diagnoses when the browser has not finished by the deadline", async () => {
  browserReports(false);
  expect(await chromiumLayoutResult("browser", ".", "profile", "file:///deck.html", 100)).toEqual({
    status: "unavailable",
    message: expect.stringContaining("タイムアウト"),
    findings: [brokenImage],
  });
});

it("returns complete browser diagnostics without waiting for the deadline", async () => {
  browserReports(true);
  expect(await chromiumLayoutResult("browser", ".", "profile", "file:///deck.html")).toEqual({
    status: "completed",
    findings: [brokenImage],
  });
});

it("publishes all requested frame numbers, or keeps findings without partial PNGs", async () => {
  const directory = await mkdtemp(join(tmpdir(), "beamer-capture-test-"));
  const output = join(directory, "images");
  const capture = () =>
    chromiumLayoutResult("browser", ".", "profile", "file:///deck.html", 1000, {
      directory: output,
      frames: [2, 4],
    });
  try {
    browserReports(true, 1);
    expect(await capture()).toEqual({
      status: "completed",
      findings: [brokenImage],
      capture: { status: "unavailable", files: [], message: expect.stringContaining("4") },
    });
    expect(await readdir(directory)).toEqual([]);

    browserReports(true);
    expect(await capture()).toEqual({
      status: "completed",
      findings: [brokenImage],
      capture: {
        status: "completed",
        files: [
          { frame: 2, file: "frame-000002.png" },
          { frame: 4, file: "frame-000004.png" },
        ],
      },
    });
    expect(await readFile(join(output, "frame-000004.png"), "utf8")).toBe("png bytes");
    expect((await readdir(output)).sort()).toEqual([
      ".deck-preview-capture-complete",
      "frame-000002.png",
      "frame-000004.png",
    ]);

    browserReports(true);
    expect(await capture()).toMatchObject({ capture: { status: "unavailable", files: [] } });
    expect(await readFile(join(output, "frame-000004.png"), "utf8")).toBe("png bytes");
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});
