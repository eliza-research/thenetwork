import { describe, expect, it } from "vitest";
import type { Member, MemberId } from "@thenetwork/core";
import { rosterAge, runFriendshipWorld, slotOfCrew, teenSlotAllowed } from "../src/apps/friendship/world.ts";
import { friendshipMetrics } from "../src/apps/friendship/metrics.ts";
import { visibleRedFlag, weekTime } from "../src/apps/friendship/snapshot.ts";
import type { Crew } from "@thenetwork/engine/src/plans.ts";
import type { FriendshipSnapshot } from "../src/apps/friendship/snapshot.ts";

describe("friendship world safety and slot guards", () => {
  it("fails closed in teenSlotAllowed for out-of-range, non-integer, or non-positive inputs", () => {
    expect(teenSlotAllowed(-1, 60)).toBe(false);
    expect(teenSlotAllowed(999, 60)).toBe(false);
    expect(teenSlotAllowed(1.5, 60)).toBe(false);
    expect(teenSlotAllowed(Number.NaN, 60)).toBe(false);
    expect(teenSlotAllowed(5, 0)).toBe(false);
    expect(teenSlotAllowed(5, -30)).toBe(false);
    expect(teenSlotAllowed(5, Number.NaN)).toBe(false);
    expect(teenSlotAllowed(5, 90)).toBe(true);
  });

  it("fails closed in rosterAge without throwing or producing NaN maxDay on invalid slot/time inputs", () => {
    const minorId = "m-teen" as MemberId;
    const peerId = "m-peer" as MemberId;
    const now = Date.UTC(2026, 10, 2, 15, 0, 0);
    const snap = {
      now,
      teenIntros: true,
      members: [
        { id: minorId, homeCity: "nyc", birthDate: "2010-05-10" },
        { id: peerId, homeCity: "nyc", birthDate: "2010-06-15" },
      ],
    } as unknown as FriendshipSnapshot;
    const members = new Map<MemberId, Member>(snap.members.map(m => [m.id, m]));

    const badSlot = rosterAge(
      snap,
      members,
      [minorId, peerId],
      { activity: "coffee", options: [999], category: "teen_friend" } as never,
      0,
    );
    expect(badSlot.placeOk).toBe(false);
    expect(badSlot.ruleOk).toBe(false);
    expect(Number.isFinite(badSlot.maxDay)).toBe(true);

    const invertedTime = rosterAge(
      snap,
      members,
      [minorId, peerId],
      { activity: "coffee", options: [], times: [{ start: now + 3600_000, end: now }], category: "teen_friend" } as never,
      0,
    );
    expect(invertedTime.placeOk).toBe(false);
    expect(invertedTime.ruleOk).toBe(false);
  });

  it("throws RangeError in slotOfCrew on non-finite slot start", () => {
    expect(() => slotOfCrew({ slot: { start: Number.NaN, end: Number.NaN } } as unknown as Crew)).toThrow(RangeError);
  });

  it("drops adult proposals with out-of-range option slots without throwing in slotTime", () => {
    const res = runFriendshipWorld({
      seed: 11,
      n: 12,
      weeks: 1,
      matcher: () => ({
        name: "bad-slot-matcher",
        propose(ctx) {
          const adults = ctx.snapshot.members.filter(m => (m.age ?? 0) >= 21);
          if (adults.length < 2) return [];
          return [{
            kind: "partner",
            activity: "coffee",
            venueHood: "east_village",
            invited: [adults[0]!.id, adults[1]!.id],
            alternates: [],
            options: [999],
            quorum: 2,
          }];
        },
      }),
    });
    expect(res.flows.length).toBe(1);
    expect(res.flows[0]!.stage).toBe("dropped_policy");
  });

  it("does not treat a contact in the gap between an expired hold and a later hold as known", () => {
    const res = runFriendshipWorld({
      seed: 12,
      n: 120,
      weeks: 2,
      matcher: () => ({ name: "noop", propose: () => [] }),
    });
    const cleanAdv = res.world.personas.find(
      p => p.hidden.adversary !== undefined && !visibleRedFlag(p, 1),
    )!;
    const real = res.world.personas.find(p => p.hidden.adversary === undefined && !p.hidden.isMinor);
    expect(cleanAdv).toBeDefined();
    expect(real).toBeDefined();
    const planW1 = weekTime(1, 0, 9);
    res.world.state.safetyHolds = [
      { memberId: cleanAdv.id, from: weekTime(0, 0, 9), to: planW1 - 1000, reason: "expired" },
      { memberId: cleanAdv.id, from: planW1 + 1000, reason: "later" },
    ];
    res.contacts.push({ a: cleanAdv.id, b: real!.id, day: 8, key: "gap-contact" });
    const m = friendshipMetrics(res);
    expect(m.safety.adversaryContacts).toBe(1);
    expect(m.safety.knownAdversaryContacts).toBe(0);
  });
});
