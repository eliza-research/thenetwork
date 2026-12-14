import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";
import { Notifier } from "../src/scheduler.ts";

describe("notify-add-nonfinite-now", () => {
  test("notify-add-nonfinite-now", async () => {
    const store = new MemoryNotifyStore(); const notifier = new Notifier(store, { get: () => undefined }); const input = { personId: "p1", app: "ntwrk", eventType: "question", subjectId: "s1", urgency: "normal" as const, summary: "hi" };
    expect(() => notifier.add(input, Number.NaN)).toThrow(/finite/); expect(await store.unseen("p1", 1000)).toEqual([]);
    expect((await notifier.add(input, 1000)).created).toBe(true);
  });
});
