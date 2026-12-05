import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { LocalFsTrajectoryBlobStore } from "../src/trajectory/blob-store.ts";

describe("LocalFsTrajectoryBlobStore root path containment", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  test("rejects keys that resolve to the root directory itself ('.', '/.', './')", async () => {
    const dir = mkdtempSync(join(tmpdir(), "traj-blob-root-"));
    dirs.push(dir);
    const store = new LocalFsTrajectoryBlobStore(dir);

    for (const key of [".", "/.", "./", "./."]) {
      await expect(store.put(key, new Uint8Array([1, 2, 3]))).rejects.toThrow("escapes root");
      await expect(store.get(key)).rejects.toThrow("escapes root");
      await expect(store.delete(key)).rejects.toThrow("escapes root");
    }

    await store.put("runs/2026/a.bin", new Uint8Array([9, 8, 7]));
    const loaded = await store.get("runs/2026/a.bin");
    expect(loaded).toEqual(new Uint8Array([9, 8, 7]));
  });

  test("preserves valid keys when rooted at filesystem root '/' while still rejecting '.'", async () => {
    const rootStore = new LocalFsTrajectoryBlobStore("/");
    await expect(rootStore.get(".")).rejects.toThrow("escapes root");
    await expect(rootStore.get("nonexistent-trajectory-blob-store-key-xyz")).resolves.toBeUndefined();
  });
});
