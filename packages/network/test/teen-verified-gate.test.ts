import { describe, expect, test } from "vitest";
import {
  evaluateVerifiedRosterGate,
  hasUnresolvedAgeSignal,
  type VerifiedMemberAgeState,
} from "../src/teen-verified-gate.ts";

const NOW_MS = Date.UTC(2026, 11, 21, 18, 0, 0); // 2026-12-21

const member = (over: Partial<VerifiedMemberAgeState> & { memberId: string; birthKey: number }): VerifiedMemberAgeState => ({
  birthExact: true,
  ageVerified: true,
  livenessVerified: true,
  ...over,
});

describe("teen-verified-gate (verified 13-17 teen rosters + 18-21 young-adult step-up)", () => {
  test("admits verified 13-17 teen friendship pair within 2-year birth gap", () => {
    const res = evaluateVerifiedRosterGate({
      app: "friendship",
      category: "social",
      nowMs: NOW_MS,
      roster: [
        member({ memberId: "t1", birthKey: 20100510 }), // 16
        member({ memberId: "t2", birthKey: 20090615 }), // 17 (< 2 yr gap)
      ],
    });
    expect(res).toEqual({ ok: true, rosterKind: "teen_friendship" });
  });

  test("rejects unverified teen or partner missing liveness/age verification", () => {
    expect(evaluateVerifiedRosterGate({
      app: "friendship",
      category: "social",
      nowMs: NOW_MS,
      roster: [
        member({ memberId: "t1", birthKey: 20100510, ageVerified: false }),
        member({ memberId: "t2", birthKey: 20090615 }),
      ],
    })).toEqual({ ok: false, reason: "teen_roster_unverified", blockedMemberId: "t1" });

    expect(evaluateVerifiedRosterGate({
      app: "friendship",
      category: "social",
      nowMs: NOW_MS,
      roster: [
        member({ memberId: "t1", birthKey: 20100510 }),
        member({ memberId: "t2", birthKey: 20080701, livenessVerified: false }), // 18yo partner
      ],
    })).toEqual({ ok: false, reason: "teen_roster_unverified", blockedMemberId: "t2" });
  });

  test("rejects teen pair exceeding 2-year gap or entering dating/work", () => {
    expect(evaluateVerifiedRosterGate({
      app: "friendship",
      category: "social",
      nowMs: NOW_MS,
      roster: [
        member({ memberId: "t1", birthKey: 20120510 }), // 14
        member({ memberId: "t2", birthKey: 20090501 }), // 17 (> 2 yr gap)
      ],
    })).toEqual({ ok: false, reason: "teen_age_gap_violation", blockedMemberId: "t2" });

    expect(evaluateVerifiedRosterGate({
      app: "love",
      category: "romance",
      nowMs: NOW_MS,
      roster: [
        member({ memberId: "t1", birthKey: 20100510 }),
        member({ memberId: "t2", birthKey: 20090615 }),
      ],
    })).toEqual({ ok: false, reason: "minor_disallowed_app" });

    expect(evaluateVerifiedRosterGate({
      app: "career",
      category: "work",
      nowMs: NOW_MS,
      roster: [
        member({ memberId: "t1", birthKey: 20100510 }),
        member({ memberId: "t2", birthKey: 20090615 }),
      ],
    })).toEqual({ ok: false, reason: "minor_disallowed_app" });
  });

  test("requires step-up verified age pass for claimed 18-21 adults in adult friendship pools", () => {
    expect(evaluateVerifiedRosterGate({
      app: "friendship",
      category: "social",
      nowMs: NOW_MS,
      roster: [
        member({ memberId: "ya1", birthKey: 20070401, ageVerified: false }), // claimed 19, unverified
        member({ memberId: "ad1", birthKey: 19950101, ageVerified: false }), // 31
      ],
    })).toEqual({ ok: false, reason: "young_adult_step_up_unverified", blockedMemberId: "ya1" });

    expect(evaluateVerifiedRosterGate({
      app: "friendship",
      category: "social",
      nowMs: NOW_MS,
      roster: [
        member({ memberId: "ya1", birthKey: 20070401, ageVerified: true }), // verified 19
        member({ memberId: "ad1", birthKey: 19950101, ageVerified: false }), // 31
      ],
    })).toEqual({ ok: true, rosterKind: "adult" });
  });

  test("never allows reviewCleared to clear safety:age_signal without a verified DOB pass", () => {
    expect(hasUnresolvedAgeSignal({
      hasAgeSignal: true,
      reviewCleared: true,
      ageVerified: false,
    })).toBe(true);

    expect(hasUnresolvedAgeSignal({
      hasAgeSignal: true,
      reviewCleared: true,
      ageVerified: true,
    })).toBe(false);

    expect(evaluateVerifiedRosterGate({
      app: "friendship",
      category: "social",
      nowMs: NOW_MS,
      roster: [
        member({ memberId: "flag1", birthKey: 20000101, hasAgeSignal: true, reviewCleared: true, ageVerified: false }),
        member({ memberId: "ad2", birthKey: 19990101 }),
      ],
    })).toEqual({ ok: false, reason: "unresolved_age_signal", blockedMemberId: "flag1" });
  });
});
