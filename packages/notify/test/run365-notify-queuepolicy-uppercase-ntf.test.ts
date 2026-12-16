import { describe, expect, test } from "vitest";
import { queuePolicy } from "../src/wiring.ts";

describe("notify-queuepolicy-uppercase-ntf", () => {
  test("notify-queuepolicy-uppercase-ntf", async () => {
    const policy = queuePolicy({ stillNeeded: async () => false }, { now: () => 1000 }); await expect(policy({ id: "NTF_abc" }, false)).resolves.toEqual({ ok: false, reason: "notification_obsolete" });
    await expect(policy({ id: "ext_1" }, false)).resolves.toEqual({ ok: true });
  });
});
