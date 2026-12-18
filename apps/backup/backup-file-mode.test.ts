// Encrypted and decrypted backup files are owner-only, even when the destination already
// exists: a write stream's mode applies only when the file is created, so a destination left
// over from an earlier run would otherwise keep its wider permissions — and the decrypted
// file is the plain dump.
import { describe, expect, test } from "vitest";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backupKey, decryptFile, encryptFile } from "./lib.ts";

const KEY = "k".repeat(24) + "-backup-test-key-0123";
const modeOf = async (p: string) => (await stat(p)).mode & 0o777;

describe("backup file permissions", () => {
  test("encrypting and decrypting onto an existing file leaves it owner-only", async () => {
    const d = await mkdtemp(join(tmpdir(), "backup-mode-"));
    try {
      const plain = Buffer.from("PlainTextCanary4711");
      await writeFile(join(d, "p"), plain);
      await writeFile(join(d, "e"), "stale");
      await chmod(join(d, "e"), 0o644);
      await encryptFile(join(d, "p"), join(d, "e"), backupKey(KEY));
      expect(await modeOf(join(d, "e"))).toBe(0o600);
      await writeFile(join(d, "out"), "stale");
      await chmod(join(d, "out"), 0o644);
      await decryptFile(join(d, "e"), join(d, "out"), backupKey(KEY));
      expect(await modeOf(join(d, "out"))).toBe(0o600);
      expect((await readFile(join(d, "out"))).equals(plain)).toBe(true);
    } finally { await rm(d, { recursive: true, force: true }); }
  });
});
