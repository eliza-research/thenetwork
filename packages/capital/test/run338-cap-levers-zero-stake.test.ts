import { describe, expect, test } from "vitest";
import { vouchCapacity } from "../src/levers.ts";

describe("cap-levers-zero-stake", () => {
  test("cap-levers-zero-stake", () => {
    const stake = (id: string, amount: number) => ({ id, member: "a", t: 1000, category: "vouch_stake", sign: -1, amount, base: 10, multiplier: 1, provenance: { eventId: id, eventType: "member_removed", counterparts: ["b"], confirmedBy: [], outcome: "stake" } }) as never;
    expect(vouchCapacity([stake("e1", 0)], 2000)).toBe(vouchCapacity([], 2000));
    expect(vouchCapacity([stake("e1", -10)], 2000)).toBeLessThan(vouchCapacity([], 2000));
  });
});
