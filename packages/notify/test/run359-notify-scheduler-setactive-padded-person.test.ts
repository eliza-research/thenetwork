import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-scheduler-setactive-padded-person", () => {
  test("notify-scheduler-setactive-padded-person", async () => {
    { const store = new MemoryNotifyStore(); const notifier = new Notifier(store, { get: async () => undefined }); await notifier.setActive(" p1 ", "claude", true); const sigs = await store.signals("p1"); expect(sigs).toHaveLength(1); expect(sigs[0]?.active).toBe(true); }
    { expect(await store.signals("p2")).toEqual([]); }
  });
});
