import { describe, expect, test } from "vitest";
import { queuePolicy } from "../src/wiring.ts";

describe("notify-queuepolicy-stillneeded-throws", () => {
  test("notify-queuepolicy-stillneeded-throws", async () => {
    { await expect(queuePolicy({ stillNeeded: async () => { throw new Error("store down"); } }, { now: () => 1000 })({ id: "ntf_x" }, false)).resolves.toEqual({ ok: false, reason: "notification_obsolete" }); }
    { await expect(queuePolicy({ stillNeeded: async () => true }, { now: () => 1000 })({ id: "ntf_x" }, false)).resolves.toEqual({ ok: true }); }
  });
});
