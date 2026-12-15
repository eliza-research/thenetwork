import { describe, expect, test } from "vitest";
import { MemoryPhotoStore, type PhotoRow } from "../src/photos.ts";

describe("plat-memory-photo-negative-limit", () => {
  test("plat-memory-photo-negative-limit", async () => {
    const store = new MemoryPhotoStore(); const admit = async () => undefined;
    const row = (id: string, personId: string): PhotoRow => ({ id, personId, app: "slop", storageKey: "a".repeat(48), contentType: "image/jpeg", bytes: 1, sha256: "b".repeat(64), consentVersion: "v", createdAt: 1000, label: null, batchId: null });
    await store.reserve(row("ph_1", "a"), admit); await store.reserve(row("ph_2", "b"), admit);
    expect(await store.holders(-1, 2000)).toEqual([]);
    expect(await store.unfinished({ limit: -1, cutoff: 2000 })).toEqual([]);
    expect(await store.holders(1, 2000)).toHaveLength(1);
  });
});
