import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-add-input-null", () => {
  test("notify-add-input-null", async () => {
    const notifier = new Notifier(new MemoryNotifyStore(), { get: () => undefined }); expect(() => notifier.add(null as never, 1000)).toThrow(/needs a summary/); expect(() => notifier.add({ summary: 42 } as never, 1000)).toThrow(/needs a summary/);
    const added = await notifier.add({ personId: "p1", app: "friends", eventType: "intro", subjectId: "s1", urgency: "normal", summary: "hi" }, 1000); expect(added.created).toBe(true);
  });
});
