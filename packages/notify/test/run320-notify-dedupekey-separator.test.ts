import { describe, expect, test } from "vitest";
import { dedupeKey, MemoryNotifyStore } from "../src/store.ts";

describe("notify-dedupekey-separator", () => {
  test("notify-dedupekey-separator", async () => {
    const a = { personId: "p|ntwrk", app: "slop", eventType: "e", subjectId: "s" };
    const b = { personId: "p", app: "ntwrk|slop", eventType: "e", subjectId: "s" };
    expect(dedupeKey(a)).not.toBe(dedupeKey(b));
    const store = new MemoryNotifyStore();
    const base = { urgency: "normal", summary: "hi" } as never;
    expect((await store.addItem({ ...a, ...base } as never, 1000)).created).toBe(true);
    expect((await store.addItem({ ...b, ...base } as never, 1000)).created).toBe(true);
    expect((await store.addItem({ ...a, ...base } as never, 1000)).created).toBe(false);
  });
});
