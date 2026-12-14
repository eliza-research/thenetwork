import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-adddelivered-return-notified", () => {
  test("notify-adddelivered-return-notified", () => {
    const store = new MemoryNotifyStore();
    const input = { personId: "p1", app: "ntwrk", eventType: "e", subjectId: "s", urgency: "normal", summary: "hi" } as never;
    const r = await store.addDelivered(input, { deliveryId: "ext_1", target: "imessage", countsTowardCap: false, sentAt: 1000 });
    expect(r.item.notifiedAt).toBe(1000);
    expect((await store.getItems([r.item.id]))[0]?.notifiedAt).toBe(1000);
  });
});
