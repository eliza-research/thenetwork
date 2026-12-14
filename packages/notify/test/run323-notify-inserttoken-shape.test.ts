import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-inserttoken-shape", async () => {
  test("notify-inserttoken-shape", () => {
    const store = new MemoryNotifyStore();
    const base = { token: "T-ABC234", personId: "p1", itemIds: ["inb_1"], issuedAt: 1000, expiresAt: 2000 };
    await expect(store.insertToken({ ...base, token: "hello" })).rejects.toThrow(RangeError);
    await expect(store.insertToken({ ...base, expiresAt: 1000 })).rejects.toThrow(RangeError);
    await expect(store.insertToken({ ...base, itemIds: ["inb_1", "inb_1"] })).rejects.toThrow(RangeError);
    await expect(store.insertToken(base)).resolves.toBe(true);
    await expect(store.insertToken(base)).resolves.toBe(false);
  });
});
