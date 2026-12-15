import { describe, expect, test } from "vitest";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backupKey, decryptFile, encryptFile } from "./lib.ts";

describe("backup file conversion", () => {
  test("encrypting or decrypting onto the source file is refused and leaves it intact", async () => {
    const dir = await mkdtemp(join(tmpdir(), "backup-guards-"));
    const file = join(dir, "db.dump");
    await writeFile(file, "dump bytes");
    const key = backupKey("k".repeat(40));
    await expect(encryptFile(file, file, key)).rejects.toThrow(/must differ/);
    await expect(decryptFile(file, join(dir, ".", "db.dump"), key)).rejects.toThrow(/must differ/);
    expect(await readFile(file, "utf8")).toBe("dump bytes");
  });
});
