import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts"; import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-readupdates-blank-token", () => {
  test("notify-readupdates-blank-token", () => {
    const store = new MemoryNotifyStore();
    const notifier = new Notifier(store, { get: () => undefined });
    await notifier.add({ personId: "p1", app: "ntwrk", eventType: "e", subjectId: "s", urgency: "normal", summary: "hi" } as never, 1000);
    await expect(notifier.readUpdates("p1", "claude", 2000, "")).resolves.toEqual([]);
    await expect(store.unseen("p1", 2000)).resolves.toHaveLength(1);
    await expect(notifier.readUpdates("p1", "claude", 2000)).resolves.toHaveLength(1);
  });
});
