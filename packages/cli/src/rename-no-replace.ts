import { lstat } from "node:fs/promises";
import { toNamespacedPath } from "node:path";
import { getSystemErrorMessage, getSystemErrorName } from "node:util";

const RENAME_EXCL = 4;
const AT_FDCWD = -100;
const RENAME_NOREPLACE = 1;
const ERROR_FILE_EXISTS = 80;
const ERROR_ALREADY_EXISTS = 183;

export class RenameNoReplaceError extends Error {
  constructor(
    message: string,
    readonly code: "EEXIST" | "E_IO",
  ) {
    super(message);
  }
}

function hasNul(path: string): boolean {
  return path.includes("\0");
}

/** Atomically publish a prepared directory only if the destination does not exist. */
export async function renameNoReplace(source: string, destination: string): Promise<void> {
  if (hasNul(source) || hasNul(destination))
    throw new RenameNoReplaceError("パスに NUL 文字を含められません", "E_IO");
  let koffi: typeof import("koffi").default;
  try {
    koffi = (await import("koffi")).default;
  } catch (error) {
    throw new RenameNoReplaceError(`排他的な公開機能を読み込めません: ${String(error)}`, "E_IO");
  }
  const failed = (errno: number) =>
    new RenameNoReplaceError(
      `検証結果の公開に失敗しました: ${getSystemErrorName(-errno)} ${getSystemErrorMessage(-errno)}`,
      errno === koffi.os.errno.EEXIST || errno === koffi.os.errno.ENOTEMPTY ? "EEXIST" : "E_IO",
    );
  try {
    if (process.platform === "darwin") {
      const rename = koffi
        .load(null)
        .func("int renamex_np(const char *from, const char *to, unsigned int flags)");
      if (rename(source, destination, RENAME_EXCL) === 0) return;
      throw failed(koffi.errno());
    }
    if (process.platform === "linux") {
      let rename: ReturnType<ReturnType<typeof koffi.load>["func"]>;
      try {
        rename = koffi
          .load(null)
          .func(
            "int renameat2(int olddirfd, const char *oldpath, int newdirfd, const char *newpath, unsigned int flags)",
          );
      } catch (error) {
        throw new RenameNoReplaceError(`renameat2 を利用できません: ${String(error)}`, "E_IO");
      }
      if (rename(AT_FDCWD, source, AT_FDCWD, destination, RENAME_NOREPLACE) === 0) return;
      throw failed(koffi.errno());
    }
    if (process.platform === "win32") {
      const library = koffi.load("kernel32.dll");
      const move = library.func(
        "int32_t __stdcall MoveFileExW(str16 from, str16 to, uint32_t flags)",
      );
      const lastError = library.func("uint32_t __stdcall GetLastError(void)");
      if (move(toNamespacedPath(source), toNamespacedPath(destination), 0)) return;
      const code = lastError();
      if (code === ERROR_FILE_EXISTS || code === ERROR_ALREADY_EXISTS)
        throw new RenameNoReplaceError("検証結果の公開に失敗しました", "EEXIST");
      // Some Windows filesystems report ACCESS_DENIED for a destination collision.
      // This check only classifies the already-failed atomic operation.
      if (
        await lstat(destination).then(
          () => true,
          () => false,
        )
      )
        throw new RenameNoReplaceError("検証結果の公開に失敗しました", "EEXIST");
      throw new RenameNoReplaceError(`検証結果の公開に失敗しました: Win32 error ${code}`, "E_IO");
    }
    throw new RenameNoReplaceError(`未対応の公開プラットフォームです: ${process.platform}`, "E_IO");
  } catch (error) {
    if (error instanceof RenameNoReplaceError) throw error;
    throw new RenameNoReplaceError(`検証結果の公開に失敗しました: ${String(error)}`, "E_IO");
  }
}
