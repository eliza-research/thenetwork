import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-readupdates-withheld-nonarray", () => {
  test("notify-readupdates-withheld-nonarray", async () => {
    { const notifier = new Notifier(new MemoryNotifyStore(), { get: () => undefined }); await notifier.add({ personId: "p1", app: "friends", eventType: "intro", subjectId: "s1", urgency: "normal", summary: "hi" }, 1000); const read = await notifier.readUpdates("p1", "claude", 2000, undefined, { withheld: () => "hi" as never }); expect(read.map(i => i.summary)).toEqual(["hi"]); }
    { const notifier = new Notifier(new MemoryNotifyStore(), { get: () => undefined }); await notifier.add({ personId: "p1", app: "friends", eventType: "intro", subjectId: "s1", urgency: "normal", summary: "hi" }, 1000); expect(await notifier.readUpdates("p1", "claude", 2000, undefined, { withheld: items => items })).toEqual([]); expect((await notifier.readUpdates("p1", "claude", 3000)).map(i => i.summary)).toEqual(["hi"]); }
    { const notifier = new Notifier(new MemoryNotifyStore(), { get: () => undefined }); await notifier.add({ personId: "p1", app: "friends", eventType: "intro", subjectId: "s1", urgency: "normal", summary: "hi" }, 1000); const read = await notifier.readUpdates("p1", "claude", 2000, undefined, { withheld: () => [null] as never }); expect(read.map(i => i.summary)).toEqual(["hi"]); }
  });
});
