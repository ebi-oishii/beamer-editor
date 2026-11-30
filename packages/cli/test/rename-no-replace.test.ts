import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { renameNoReplace } from "../src/rename-no-replace.ts";

const directories: string[] = [];

async function directory() {
  const path = await mkdtemp(join(tmpdir(), "beamer-rename-"));
  directories.push(path);
  return path;
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

it("publishes a completed directory without replacing an empty target", async () => {
  const parent = await directory();
  const source = join(parent, "stage");
  const target = join(parent, "result");
  await mkdir(source);
  await writeFile(join(source, "report.json"), "{}\n");
  await renameNoReplace(source, target);
  expect(existsSync(join(target, "report.json"))).toBe(true);

  for (const name of ["empty", "populated"]) {
    const rejectedSource = join(parent, `stage-${name}`);
    await mkdir(rejectedSource);
    await mkdir(join(parent, name));
    if (name === "populated") await writeFile(join(parent, name, "sentinel"), "keep\n");
    await expect(renameNoReplace(rejectedSource, join(parent, name))).rejects.toMatchObject({
      code: "EEXIST",
    });
  }

  const fileSource = join(parent, "stage-file");
  const fileTarget = join(parent, "file-target");
  await mkdir(fileSource);
  await writeFile(fileTarget, "keep\n");
  await expect(renameNoReplace(fileSource, fileTarget)).rejects.toMatchObject({ code: "EEXIST" });
  expect(await readFile(fileTarget, "utf8")).toBe("keep\n");

  const linkSource = join(parent, "stage-link");
  const linkTarget = join(parent, "link-target");
  await mkdir(linkSource);
  await symlink(
    process.platform === "win32" ? parent : join(parent, "missing-target"),
    linkTarget,
    process.platform === "win32" ? "junction" : "file",
  );
  await expect(renameNoReplace(linkSource, linkTarget)).rejects.toMatchObject({ code: "EEXIST" });
});
