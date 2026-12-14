import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-adddelivered-shape", () => {
  test("notify-adddelivered-shape", async () => {
    const store = new MemoryNotifyStore(); const input = { personId: "p1", app: "ntwrk", eventType: "question", subjectId: "s1", urgency: "normal" as const, summary: "hi" };
    await expect(store.addDelivered(input, { deliveryId: "ext_1", target: "sms", countsTowardCap: "false" as never, sentAt: 1000 })).rejects.toThrow(/addDelivered/);
    await expect(store.addDelivered(input, { deliveryId: "ext_1", target: "sms", countsTowardCap: false, sentAt: Number.NaN })).rejects.toThrow(/addDelivered/);
    expect((await store.addDelivered(input, { deliveryId: "ext_1", target: "sms", countsTowardCap: false, sentAt: 1000 })).created).toBe(true);
  });
});
