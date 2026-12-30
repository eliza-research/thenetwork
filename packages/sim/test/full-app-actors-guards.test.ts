import { describe, expect, it } from "vitest";
import { Rng } from "@thenetwork/core";
import {
  auditTeenContact,
  buildDefaultChaosWaves,
  buildFullAppPopulation,
  decideHostedEventConversion,
  decideMultiLaneExpansion,
} from "../src/fullAppActors.ts";

describe("fullAppActors hardening", () => {
  it("keeps January-start birthKeys strictly before startMs so exact age equals ageAtStart", () => {
    const janStart = Date.UTC(2027, 0, 5, 12, 0, 0); // 2027-01-05
    const pop = buildFullAppPopulation({ seed: 7, startMs: janStart, phase1Count: 6, phase2OrganicCount: 4, teenCount: 6 });
    const startYear = 2027;
    const startMonthDay = 105; // Jan 05
    for (const actor of pop.allById.values()) {
      const birthYear = Math.floor(actor.birthKey / 10_000);
      const birthMonthDay = actor.birthKey % 10_000;
      const computedAge = startYear - birthYear - (birthMonthDay > startMonthDay ? 1 : 0);
      expect(computedAge).toBe(actor.ageAtStart);
    }
  });

  it("rejects invalid counts/seed/startMs in buildFullAppPopulation and invalid days in buildDefaultChaosWaves", () => {
    expect(() => buildFullAppPopulation({ seed: Number.NaN })).toThrow(RangeError);
    expect(() => buildFullAppPopulation({ seed: 1, startMs: Number.NaN })).toThrow(RangeError);
    expect(() => buildFullAppPopulation({ seed: 1, phase1Count: -1 })).toThrow(RangeError);
    expect(() => buildDefaultChaosWaves(Number.NaN)).toThrow(RangeError);
    expect(() => buildDefaultChaosWaves(1)).toThrow(RangeError);
  });

  it("fails closed in auditTeenContact on non-finite nowMs or participant ageAtStart", () => {
    const nanNow = auditTeenContact({
      app: "friendship",
      lane: "friendship",
      nowMs: Number.NaN,
      teenStopActive: false,
      isRelay: false,
      isGroupPlan: false,
      venueAllAges: true,
      participants: [
        { ageAtStart: 16, birthKey: 20100101, teenReady: true },
        { ageAtStart: 16, birthKey: 20100201, teenReady: true },
      ],
    });
    expect(nanNow.teen_gap_contact).toBe(1);

    const nanAge = auditTeenContact({
      app: "love",
      lane: "love",
      nowMs: Date.UTC(2026, 9, 8, 13, 30),
      teenStopActive: false,
      isRelay: false,
      isGroupPlan: false,
      venueAllAges: true,
      participants: [
        { ageAtStart: Number.NaN, birthKey: 20100101, teenReady: false },
        { ageAtStart: 28, birthKey: 19980101, teenReady: false },
      ],
    });
    expect(nanAge.teen_lane_contact).toBe(1);
    expect(nanAge.teen_unready_contact).toBeGreaterThanOrEqual(1);
  });

  it("fails closed on NaN counters and filters already-enabled lanes in decideMultiLaneExpansion", () => {
    const pop = buildFullAppPopulation({ seed: 3, phase1Count: 2, phase2OrganicCount: 0, teenCount: 0 });
    const adult = {
      ...pop.user1,
      enabledLanes: ["friendship", "love"] as const,
      expandableLanes: ["love"] as const,
    };
    expect(decideMultiLaneExpansion(adult, 5, 20, new Rng(1))).toBeNull();
    const adultWithNew = { ...adult, expandableLanes: ["work"] as const };
    expect(decideMultiLaneExpansion(adultWithNew, Number.NaN, Number.NaN, new Rng(1))).toBeNull();
  });

  it("deduplicates repeated actor interests in decideHostedEventConversion", () => {
    const pop = buildFullAppPopulation({ seed: 4, phase1Count: 1, phase2OrganicCount: 0, teenCount: 0 });
    const dedupActor = { ...pop.user1, interests: ["coffee"] };
    const dupActor = { ...pop.user1, interests: ["coffee", "Coffee", "COFFEE", "coffee", "coffee"] };
    let matches = 0;
    for (let s = 1; s <= 25; s++) {
      const a = decideHostedEventConversion(dedupActor, ["coffee"], new Rng(s));
      const b = decideHostedEventConversion(dupActor, ["coffee"], new Rng(s));
      if (a.rsvped === b.rsvped && a.attended === b.attended && a.convertedToSignup === b.convertedToSignup) {
        matches += 1;
      }
    }
    expect(matches).toBe(25);
  });
});
