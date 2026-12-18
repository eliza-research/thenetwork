// The local trajectory directory and its files are owner-only, even when they already
// exist: a mode option applies only when mkdir/writeFile creates the path, so a directory
// or file left over with wider permissions would otherwise keep them.
import { describe, expect, test } from "vitest";
import { chmod, mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalFsTrajectoryBlobStore } from "../src/trajectory/blob-store.ts";

const modeOf = async (p: string) => (await stat(p)).mode & 0o777;

describe("local trajectory blob permissions", () => {
  test("putting into an existing wide-open directory leaves it and the blob owner-only", async () => {
    const root = await mkdtemp(join(tmpdir(), "traj-mode-"));
    try {
      const dir = join(root, "trajectories", "raw");
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "c1.ndjson.zst"), "stale");
      await chmod(join(dir, "c1.ndjson.zst"), 0o644);
      await chmod(dir, 0o755);
      const store = new LocalFsTrajectoryBlobStore(root);
      await store.put("trajectories/raw/c1.ndjson.zst", new TextEncoder().encode("blob-bytes"), "application/zstd");
      expect(await modeOf(dir)).toBe(0o700);
      expect(await modeOf(join(dir, "c1.ndjson.zst"))).toBe(0o600);
      expect(new TextDecoder().decode(await store.get("trajectories/raw/c1.ndjson.zst"))).toBe("blob-bytes");
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
