import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";
import { Notifier } from "../src/scheduler.ts";

describe("notify-shownsubjects-nonarray", () => {
  test("notify-shownsubjects-nonarray", async () => {
    const store = new MemoryNotifyStore(); const notifier = new Notifier(store, { get: () => undefined });
    await notifier.add({ personId: "p1", app: "ntwrk", eventType: "question", subjectId: "s", urgency: "normal", summary: "hi" }, 1000);
    expect(await notifier.shownSubjects("p1", "claude", "s" as never, 2000)).toEqual([]); expect((await store.unseen("p1", 2000)).length).toBe(1);
    expect((await notifier.shownSubjects("p1", "claude", ["s"], 3000)).length).toBe(1);
  });
});
