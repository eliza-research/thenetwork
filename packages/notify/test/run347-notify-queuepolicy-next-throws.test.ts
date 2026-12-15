import { describe, expect, test } from "vitest";
import { queuePolicy } from "../src/wiring.ts";

describe("notify-queuepolicy-next-throws", () => {
  test("notify-queuepolicy-next-throws", async () => {
    { await expect(queuePolicy({ stillNeeded: async () => true }, { now: () => 1000 }, async () => { throw new Error("checks down"); })({ id: "row1" }, false)).resolves.toEqual({ ok: false, reason: "recipient_check_error" }); }
    { await expect(queuePolicy({ stillNeeded: async () => true }, { now: () => 1000 }, async () => ({ ok: true as const }))({ id: "row1" }, false)).resolves.toEqual({ ok: true }); }
  });
});
