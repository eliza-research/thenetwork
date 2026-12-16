import { describe, expect, test } from "vitest";
import { MemoryPhotoStore, type PhotoRow } from "../src/photos.ts";

const admit = async () => undefined;
const row = (id: string, personId: string): PhotoRow => ({
  id, personId, app: "slop", storageKey: "a".repeat(48), contentType: "image/jpeg",
  bytes: 100, sha256: "b".repeat(64), consentVersion: "2026-11-23",
  createdAt: 1_000, label: null, batchId: null,
});

describe("MemoryPhotoStore identity", () => {
  test("reserving an existing id does not replace the stored row", async () => {
    const store = new MemoryPhotoStore();
    expect(await store.reserve(row("ph_1", "person_a"), admit)).toBeUndefined();
    expect(await store.confirm(row("ph_1", "person_a"), 2_000, admit)).toBe(true);
    await expect(store.reserve(row("ph_1", "person_b"), admit)).rejects.toThrow("duplicate photo id");
    const kept = await store.get("ph_1");
    expect(kept?.personId).toBe("person_a");
  });
  test("confirming another person's reservation fails", async () => {
    const store = new MemoryPhotoStore();
    expect(await store.reserve(row("ph_2", "person_a"), admit)).toBeUndefined();
    expect(await store.confirm(row("ph_2", "person_b"), 2_000, admit)).toBe(false);
    expect(await store.get("ph_2")).toBeUndefined();
    expect(await store.confirm(row("ph_2", "person_a"), 2_000, admit)).toBe(true);
  });
  test("banned-hash lookup trims like the ban write does", async () => {
    const store = new MemoryPhotoStore();
    await store.banMediaHashes([" ABC123 "], "person_a", 1_000);
    expect(await store.isBannedMediaHash("abc123")).toBe(true);
    expect(await store.isBannedMediaHash(" abc123 ")).toBe(true);
  });
});
