import { describe, expect, test } from "vitest";
import { queuePolicy } from "../src/wiring.ts";
import { Notifier } from "../src/scheduler.ts";

describe("notify-queuepolicy-uppercase-ntf", () => {
  test("notify-queuepolicy-uppercase-ntf", async () => {
    const policy = queuePolicy({ stillNeeded: async () => false }, { now: () => 1000 }); await expect(policy({ id: "NTF_abc" }, false)).resolves.toEqual({ ok: false, reason: "notification_obsolete" });
    await expect(policy({ id: "ext_1" }, false)).resolves.toEqual({ ok: true });
    const notifier = new Notifier({} as never, {} as never);
    await expect(notifier.recordSent({} as never, { deliveryId: "NTF_abc123", channel: "sms", countsTowardCap: false, sentAt: 1 })).rejects.toThrow(/ntf_/);
    await expect(notifier.recordSent({} as never, { deliveryId: " ntf_abc ", channel: "sms", countsTowardCap: false, sentAt: 1 })).rejects.toThrow(/ntf_/);
  });
});
