import { describe, expect, test } from "vitest";
import { vouchCapacity } from "../src/levers.ts";

describe("cap-levers-lost-duplicate-invitee", () => {
  test("cap-levers-lost-duplicate-invitee", () => {
    const stake = (id: string, invitee: string) => ({ id, member: "a", t: 1000, category: "vouch_stake", sign: -1, amount: -10, base: 10, multiplier: 1, provenance: { eventId: id, eventType: "member_removed", counterparts: [invitee], confirmedBy: [], outcome: "stake" } }) as never;
    expect(vouchCapacity([stake("e1", "b"), stake("e2", "b")], 2000)).toBe(vouchCapacity([stake("e1", "b")], 2000));
    expect(vouchCapacity([stake("e1", "b"), stake("e2", "c")], 2000)).toBeLessThan(vouchCapacity([stake("e1", "b")], 2000));
  });
});
