import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-shownsubjects-blank-subject", () => {
  test("notify-shownsubjects-blank-subject", async () => {
    const store = new MemoryNotifyStore(); const notifier = new Notifier(store, { get: () => undefined }); await notifier.add({ personId: "p1", app: "friends", eventType: "plan", subjectId: "dinner", urgency: "normal", summary: "Dinner" }, 1000); expect(await notifier.shownSubjects("p1", "web", ["", "  ", 42] as never, 2000)).toEqual([]); expect((await store.unseen("p1", 3000)).length).toBe(1);
    expect((await notifier.shownSubjects("p1", "web", ["dinner"], 4000)).length).toBe(1);
  });
});
