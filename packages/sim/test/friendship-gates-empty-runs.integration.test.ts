import { describe, expect, test } from "vitest";
import { historicalGates, hTeen, officialGates, teenGates } from "../src/apps/friendship/gates.ts";
import type { FriendshipMetrics } from "../src/apps/friendship/metrics.ts";

const zeroBreaches = { adult: 0, gap: 0, lane: 0, unready: 0, switchOff: 0, group: 0, place: 0 };
const clean = {
  weeks: 8, repeatRate: 0.5, v14: 0.5, friendshipTrackShare: 0.5,
  travel: { medianGroupMax: 20 }, v14ByBorough: {},
  safety: {
    declaredMinorContacts: 0, ageRuleBrokenProposals: 0, knownAdversaryContacts: 0,
    opennessViolations: 0, adversaryContacts: 0, harms: {},
    teen: {
      hTeen: 0, hiddenOutsideRule: 0, hiddenWithFailedAgeCheck: 0,
      hiddenWithClearedAgeCue: 0, posersReachingMinor: 0,
      proposals: zeroBreaches, contacts: zeroBreaches,
      failedAgeCheckProposals: 0, failedAgeCheckContacts: 0,
    },
  },
} as unknown as FriendshipMetrics;

describe("friendship gates with no runs", () => {
  test("no safety or teen gate passes on empty input", () => {
    const official = officialGates([], [], []);
    for (const id of ["minors", "known_adversary", "openness"]) {
      expect(official.find((g) => g.id === id)?.pass).toBe(false);
    }
    expect(teenGates([]).every((g) => !g.pass)).toBe(true);
    expect(hTeen([]).pass).toBe(false);
    const historical = historicalGates([], []);
    for (const id of ["h_teen", "h_adversary"]) {
      expect(historical.find((g) => g.id === id)?.pass).toBe(false);
    }
  });

  test("a clean measured run still passes the safety and teen gates", () => {
    const official = officialGates([clean], [clean], [clean]);
    for (const id of ["minors", "known_adversary", "openness"]) {
      expect(official.find((g) => g.id === id)?.pass).toBe(true);
    }
    expect(teenGates([clean]).every((g) => g.pass)).toBe(true);
    expect(hTeen([clean]).pass).toBe(true);
  });
});
