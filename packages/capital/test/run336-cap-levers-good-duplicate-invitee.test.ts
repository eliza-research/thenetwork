import { describe, expect, test } from "vitest";
import { vouchCapacity } from "../src/levers.ts";

describe("cap-levers-good-duplicate-invitee", () => {
  test("cap-levers-good-duplicate-invitee", () => {
    const good = (id: string, invitee: string) => ({ id, member: "a", t: 1000, category: "vouch", sign: 1, amount: 10, base: 10, multiplier: 1, provenance: { eventId: id, eventType: "value_received", counterparts: [invitee], confirmedBy: [], outcome: "vouch" } }) as never;
    expect(vouchCapacity([good("e1", "b"), good("e2", "b")], 2000)).toBe(vouchCapacity([good("e1", "b")], 2000));
    expect(vouchCapacity([good("e1", "b"), good("e2", "c")], 2000)).toBeGreaterThan(vouchCapacity([good("e1", "b")], 2000));
  });
});
