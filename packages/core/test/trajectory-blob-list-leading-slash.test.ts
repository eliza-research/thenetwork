import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { LocalFsTrajectoryBlobStore } from "../src/trajectory/blob-store.ts";

describe("trajectory blob list leading slash", () => {
  test("the local store lists keys put with a leading slash by that same spelling", async () => {
    const dir = await mkdtemp(join(tmpdir(), "trajectory-blob-list-"));
    try {
      const store = new LocalFsTrajectoryBlobStore(dir);
      await store.put("/a/b", new Uint8Array([1]));
      await store.put("/a/c", new Uint8Array([2]));
      await expect(store.list("/a")).resolves.toEqual({ keys: ["a/b", "a/c"], isTruncated: false });
      await expect(store.list("a", "/a/b")).resolves.toEqual({ keys: ["a/c"], isTruncated: false });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
