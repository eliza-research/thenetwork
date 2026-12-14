import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-readupdates-visible-duplicate", () => {
  test("notify-readupdates-visible-duplicate", async () => {
    const store = new MemoryNotifyStore();
    const notifier = new Notifier(store, { get: () => undefined });
    await notifier.add({ personId: "p1", app: "friends", eventType: "plan", subjectId: "s1", urgency: "normal", summary: "hi" } as never, 1000);
    const read = await notifier.readUpdates("p1", "claude", 2000, undefined, { visible: async items => [items[0]!, items[0]!] });
    expect(read).toHaveLength(1);
  });
});
