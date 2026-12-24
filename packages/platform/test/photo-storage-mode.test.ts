// The local photo directory and its files are owner-only, even when they already exist:
// a mode option applies only when mkdir/writeFile creates the path, so a directory or
// file left over with wider permissions would otherwise keep them.
import { describe, expect, test } from "vitest";
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalDiskPhotoStorage } from "../src/photos.ts";

const modeOf = async (p: string) => (await stat(p)).mode & 0o777;

describe("local photo storage permissions", () => {
  test("putting into an existing wide-open directory leaves it and the photo owner-only", async () => {
    const dir = await mkdtemp(join(tmpdir(), "photo-mode-"));
    try {
      const key = "a".repeat(48);
      await writeFile(join(dir, key), "stale");
      await chmod(join(dir, key), 0o644);
      await chmod(dir, 0o755);
      const store = new LocalDiskPhotoStorage(dir);
      await store.put(key, new TextEncoder().encode("photo-bytes"));
      expect(await modeOf(dir)).toBe(0o700);
      expect(await modeOf(join(dir, key))).toBe(0o600);
      expect(new TextDecoder().decode(await store.get(key))).toBe("photo-bytes");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
