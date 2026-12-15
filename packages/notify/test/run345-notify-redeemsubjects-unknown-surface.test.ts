import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-redeemsubjects-unknown-surface", () => {
  test("notify-redeemsubjects-unknown-surface", async () => {
    { const store = new MemoryNotifyStore(); const notifier = new Notifier(store, { get: () => undefined }); await expect(notifier.redeemSubjects("p1", "bogus" as never, "T-7F3K9Q", 1000)).resolves.toBeNull(); await expect(store.signals("p1")).resolves.toEqual([]); }
    { const store2 = new MemoryNotifyStore(); const notifier2 = new Notifier(store2, { get: () => undefined }); await expect(notifier2.redeemSubjects("p1", "claude", "T-7F3K9Q", 1000)).resolves.toBeNull(); expect((await store2.signals("p1")).length).toBe(1); }
  });
});
