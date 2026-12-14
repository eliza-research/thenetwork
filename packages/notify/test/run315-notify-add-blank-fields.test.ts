import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-add-blank-fields", () => {
  test("notify-add-blank-fields", () => {
    const n = new Notifier(new MemoryNotifyStore(), { get: async () => undefined });
    expect(() => n.add({ personId: " ", app: "ntwrk", eventType: "x", subjectId: "s1", urgency: "normal", summary: "hi" } as never, 0)).toThrow(/personId/);
  });
});
