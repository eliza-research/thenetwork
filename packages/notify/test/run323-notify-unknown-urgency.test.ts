import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-unknown-urgency", async () => {
  test("notify-unknown-urgency", () => {
    const notifier = new Notifier(new MemoryNotifyStore(), { get: () => undefined });
    const input = { personId: "p1", app: "ntwrk", eventType: "e", subjectId: "s", summary: "hi" };
    await expect(notifier.add({ ...input, urgency: "urgnet" } as never, 1000)).rejects.toThrow(/urgency/);
    await expect(notifier.add({ ...input, urgency: "urgent" } as never, 1000)).resolves.toMatchObject({ created: true });
  });
});
