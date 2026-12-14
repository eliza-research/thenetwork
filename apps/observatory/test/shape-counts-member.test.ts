import { describe, expect, test } from "vitest";
import { countsMember } from "../src/shape.ts";
import type { ObsMember } from "../src/types.ts";

describe("countsMember counts-only shaping", () => {
  test("drops neighbourhood, inviter edge and exact join time", () => {
    const member = {
      id: "mem_123456",
      name: "Real Name",
      city: "nyc",
      area: "Williamsburg",
      state: "active",
      joined: true,
      joinedAt: 1765000000000,
      minor: false,
      invitedBy: "mem_999999",
      counters: { msgsIn: 1, msgsOut: 2, proactive: 0, proposals: 3, accepted: 1, meetings: 1, enjoymentSum: 0.9, enjoymentN: 1 },
    } as unknown as ObsMember;

    const shaped = countsMember(member);
    expect(shaped.name).not.toBe("Real Name");
    expect(shaped.area).toBeUndefined();
    expect(shaped.invitedBy).toBeUndefined();
    expect(shaped.joinedAt).toBeUndefined();
    expect(shaped.counters.proposals).toBe(3);
  });
});
