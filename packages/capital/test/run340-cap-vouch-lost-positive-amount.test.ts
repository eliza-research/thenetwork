import { describe, expect, test } from "vitest";
import { vouchCapacity } from "../src/levers.ts";

describe("cap-vouch-lost-positive-amount", () => {
  test("cap-vouch-lost-positive-amount", () => {
    const stake = (id: string, amount: number) => ({ id, member: "a", t: 1000, category: "vouch_stake", sign: -1, amount, base: 10, multiplier: 1, provenance: { eventId: id, eventType: "member_removed", counterparts: ["b"], confirmedBy: [], outcome: "stake" } });
    expect(vouchCapacity([stake("s1", 10)] as never, 2000)).toBe(vouchCapacity([] as never, 2000));
    expect(vouchCapacity([stake("s2", -10)] as never, 2000)).toBeLessThan(vouchCapacity([] as never, 2000));
  });
});
