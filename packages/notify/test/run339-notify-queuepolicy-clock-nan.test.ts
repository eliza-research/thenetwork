import { describe, expect, test } from "vitest";
import { queuePolicy } from "../src/wiring.ts";

describe("notify-queuepolicy-clock-nan", () => {
  test("notify-queuepolicy-clock-nan", async () => {
    let calls = 0; const policy = queuePolicy({ stillNeeded: async () => { calls++; return true; } } as never, { now: () => Number.NaN } as never); expect(await policy({ id: "ntf_abc" }, false)).toEqual({ ok: false, reason: "notification_obsolete" }); expect(calls).toBe(0);
    const ok = queuePolicy({ stillNeeded: async () => true } as never, { now: () => 1000 } as never); expect(await ok({ id: "ntf_abc" }, false)).toEqual({ ok: true }); expect(await ok({ id: "other" }, false)).toEqual({ ok: true });
  });
});
