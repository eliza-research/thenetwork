import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-readupdates-opts-null", () => {
  test("notify-readupdates-opts-null", async () => {
    const store = new MemoryNotifyStore(); const notifier = new Notifier(store, { get: () => undefined }); await notifier.add({ personId: "p1", app: "friends", eventType: "plan", subjectId: "coffee", urgency: "normal", summary: "Coffee tomorrow?" }, 1000); const items = await notifier.readUpdates("p1", "claude", 2000, undefined, null as never); expect(items.map(i => i.summary)).toEqual(["Coffee tomorrow?"]);
    expect(await notifier.readUpdates("p1", "claude", 3000)).toEqual([]);
  });
});
