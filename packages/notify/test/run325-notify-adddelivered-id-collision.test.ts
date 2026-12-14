import { describe, expect, test } from "vitest";
import { MemoryNotifyStore } from "../src/store.ts";

describe("notify-adddelivered-id-collision", () => {
  test("notify-adddelivered-id-collision", async () => {
    const store = new MemoryNotifyStore();
    const input = (subjectId: string) => ({ personId: "p1", app: "friends", eventType: "plan", subjectId, urgency: "normal", summary: "hi" }) as never;
    await store.addDelivered(input("a"), { deliveryId: "ext_1", target: "imessage", countsTowardCap: true, sentAt: 1000 } as never);
    await expect(store.addDelivered(input("b"), { deliveryId: "ext_1", target: "imessage", countsTowardCap: true, sentAt: 2000 } as never)).rejects.toThrow(/already recorded/);
    await expect(store.addDelivered(input("b"), { deliveryId: "ext_2", target: "imessage", countsTowardCap: true, sentAt: 3000 } as never)).resolves.toMatchObject({ created: true });
    await expect(store.addDelivered(input("c"), { deliveryId: "ext_3", target: "imessage", countsTowardCap: true, sentAt: 4000 } as never)).resolves.toMatchObject({ created: true });
  });
});
