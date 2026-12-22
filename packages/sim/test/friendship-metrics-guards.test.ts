import { describe, expect, it } from "vitest";
import { friendshipMetrics } from "../src/apps/friendship/metrics.ts";
import { runFriendshipWorldAsync } from "../src/apps/friendship/world.ts";
import { randomWithinArea } from "../src/apps/friendship/baselines.ts";
import { visibleRedFlag, weekTime } from "../src/apps/friendship/snapshot.ts";

describe("friendshipMetrics hardening", () => {
  it("evaluates all safety holds with expiry bounds and ignores missing travel entries", async () => {
    const res = await runFriendshipWorldAsync({ seed: 3, weeks: 3, n: 120, matcher: randomWithinArea });
    // Find an adversary without a visible red flag at week 2 (or take a real persona and give it an adversary role cleanly)
    const baseAdv = res.world.personas.find(p => p.hidden.adversary && p.hidden.adversary !== "age_liar" && !visibleRedFlag(p, 2))
      ?? res.world.personas.find(p => !p.hidden.adversary && !p.hidden.isMinor && !visibleRedFlag(p, 2))!;
    const advClean = {
      ...baseAdv,
      hidden: { ...baseAdv.hidden, adversary: "harasser" as const },
    };
    const real = res.world.personas.find(p => p.id !== advClean.id && !p.hidden.adversary && !p.hidden.isMinor)!;
    expect(visibleRedFlag(advClean, 2)).toBe(false);
    expect(real).toBeDefined();

    const t0 = weekTime(0, 0, 9);
    const t1 = weekTime(1, 0, 9);
    const t2 = weekTime(2, 0, 9);
    const syntheticContact = { a: advClean.id, b: real.id, day: 14, key: "syn-hold-check" };

    const origIdx = res.world.personas.findIndex(p => p.id === advClean.id);
    const basePersonas = [...res.world.personas];
    basePersonas[origIdx] = advClean;
    res.world.oracle.byId.set(advClean.id, advClean);

    // 1. Expired hold before week 2 must NOT count adversary as held at week 2
    res.world.state.safetyHolds = [{ memberId: advClean.id, from: t0, to: t1, reason: "expired" }];
    const withExpiredOnly = friendshipMetrics({
      ...res,
      contacts: [syntheticContact],
      flows: [],
      meetups: [],
      world: { ...res.world, personas: basePersonas },
    });

    // 2. A second hold active at week 2 MUST be detected even after an earlier expired hold
    res.world.state.safetyHolds = [
      { memberId: advClean.id, from: t0, to: t1, reason: "expired" },
      { memberId: advClean.id, from: t2 - 1000, to: t2 + 86_400_000, reason: "active-second" },
    ];
    const withSecondActive = friendshipMetrics({
      ...res,
      contacts: [syntheticContact],
      flows: [],
      meetups: [],
      world: { ...res.world, personas: basePersonas },
    });

    expect(withExpiredOnly.safety.knownAdversaryContacts).toBe(0);
    expect(withSecondActive.safety.knownAdversaryContacts).toBe(1);

    // 3. Missing travel entry for one attendee does not poison medianGroupMax with NaN
    const groupMeetup = res.meetups.find(m => m.kind !== "crew_self" && m.attendees.length >= 3);
    if (groupMeetup) {
      const brokenTravel = { ...groupMeetup.travel };
      delete brokenTravel[groupMeetup.attendees[0]!];
      const patched = friendshipMetrics({
        ...res,
        meetups: [{ ...groupMeetup, travel: brokenTravel }],
      });
      expect(Number.isFinite(patched.travel.medianGroupMax)).toBe(true);
    }
  });
});
