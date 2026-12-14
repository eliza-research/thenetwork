import { describe, expect, test } from "vitest";
import { Notifier } from "../src/scheduler.ts";
import { MemoryNotifyStore } from "../src/store.ts";

const input = { personId: "person-1", app: "friends", eventType: "plan", subjectId: "dinner", urgency: "normal" as const, summary: "Dinner at 7 is confirmed." };
const setup = () => new Notifier(new MemoryNotifyStore(), { get: () => undefined });

describe("recordSent reserved delivery prefix", () => {
  test("capitalised spellings of the reserved prefix are refused", async () => {
    for (const deliveryId of ["NTF_abc", "Ntf_abc", "ntf_abc"]) {
      await expect(setup().recordSent(input, { deliveryId, channel: "imessage", countsTowardCap: false, sentAt: 1 }))
        .rejects.toThrow("ntf_ delivery ids belong to the scheduler");
    }
  });
  test("an ordinary delivery id is recorded", async () => {
    await expect(setup().recordSent(input, { deliveryId: "msg-123", channel: "imessage", countsTowardCap: false, sentAt: 1 }))
      .resolves.toBeDefined();
  });
});
