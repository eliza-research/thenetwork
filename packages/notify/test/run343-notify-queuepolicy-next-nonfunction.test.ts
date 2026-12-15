import { describe, expect, test } from "vitest";
import { queuePolicy } from "../src/wiring.ts";

describe("notify-queuepolicy-next-nonfunction", () => {
  test("notify-queuepolicy-next-nonfunction", async () => {
    { const notifier = { stillNeeded: async () => true } as never; const clock = { now: () => 0 } as never; expect(() => queuePolicy(notifier, clock, "check" as never)).toThrow(/next must be a function/); }
    { const notifier = { stillNeeded: async () => true } as never; const clock = { now: () => 0 } as never; expect(await queuePolicy(notifier, clock)({ id: "row_1" }, false)).toEqual({ ok: true }); }
    { const clock = { now: () => 0 } as never; expect(() => queuePolicy({} as never, clock)).toThrow(/stillNeeded/); }
    { const notifier = { stillNeeded: async () => true } as never; expect(() => queuePolicy(notifier, {} as never)).toThrow(/clock must provide now/); }
  });
});
