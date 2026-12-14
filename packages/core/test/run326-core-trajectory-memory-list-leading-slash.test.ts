import { describe, expect, test } from "vitest";
import { MemoryTrajectoryBlobStore } from "../src/trajectory/blob-store.ts";

describe("core-trajectory-memory-list-leading-slash", () => {
  test("core-trajectory-memory-list-leading-slash", async () => {
    const store = new MemoryTrajectoryBlobStore();
    await store.put("/a/b", new Uint8Array([1]));
    await expect(store.list("/a")).resolves.toEqual({ keys: ["a/b"], isTruncated: false });
    await expect(store.list("a", "/a/a")).resolves.toEqual({ keys: ["a/b"], isTruncated: false });
  });
});
