import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-summary-invisible", () => {
  test("notify-summary-invisible", async () => {
    const notifier = new Notifier(new MemoryNotifyStore(), { get: () => undefined });
    await expect(notifier.add({ personId: "p1", app: "friends", eventType: "plan", subjectId: "s1", urgency: "normal", summary: "\u200b\ufeff" }, 1000)).rejects.toThrow(/summary/);
    await expect(notifier.add({ personId: "p1", app: "friends", eventType: "plan", subjectId: "s2", urgency: "normal", summary: 42 } as never, 1000)).rejects.toThrow(/summary/);
    expect((await notifier.add({ personId: "p1", app: "friends", eventType: "plan", subjectId: "s3", urgency: "normal", summary: "Dinner at 7." }, 1000)).created).toBe(true);
  });
});
