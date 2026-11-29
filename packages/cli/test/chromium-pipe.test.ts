import { type SpawnOptions, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { expect, it, vi } from "vitest";
import { chromiumLayoutResult } from "../src/chromium-pipe.ts";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

const brokenImage = { code: "B001", frame: 2 };

function browserReports(complete: boolean) {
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
        const { id, method } = JSON.parse(String(chunk).slice(0, -1));
        const result =
          method === "Runtime.evaluate"
            ? { result: { value: JSON.stringify({ complete, findings: [brokenImage] }) } }
            : { targetId: "target", sessionId: "session" };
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
