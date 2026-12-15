import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-readupdates-visible-nonarray", () => {
  test("notify-readupdates-visible-nonarray", async () => {
    const store = new MemoryNotifyStore(); const notifier = new Notifier(store, { get: () => undefined }); await notifier.add({ personId: "p1", app: "friends", eventType: "intro", subjectId: "s1", urgency: "normal", summary: "hi" }, 1000); const read = await notifier.readUpdates("p1", "claude", 2000, undefined, { visible: async () => "hi" as never }); expect(read.map(i => i.summary)).toEqual(["hi"]);
    const again = await notifier.readUpdates("p1", "claude", 3000); expect(again).toEqual([]);
  });
});
