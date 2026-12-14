import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";
import { Notifier } from "../src/scheduler.ts";

describe("notify-readupdates-blank-app", () => {
  test("notify-readupdates-blank-app", async () => {
    const input = (subjectId: string) => ({ personId: "p1", app: "friends", eventType: "intro", subjectId, urgency: "normal", summary: "hi" }) as never; const store = new MemoryNotifyStore(); const notifier = new Notifier(store, { get: () => undefined }); await store.addItem(input("s1"), 1000); await store.addItem({ ...input("s2"), app: "slop" } as never, 1000); const friends = await notifier.readUpdates("p1", "claude", 2000, undefined, { app: " friends " }); expect(friends.length).toBe(1); expect(friends[0]?.app).toBe("friends");
    const rest = await notifier.readUpdates("p1", "claude", 2000, undefined, { app: "  " }); expect(rest.length).toBe(1); expect(rest[0]?.app).toBe("slop");
  });
});
