import { describe, expect, test } from "vitest";
import { memberQualityBandOf, memberVampireTierOf } from "../src/filters.ts";

const world = (input: Record<string, unknown>) =>
  ({ input, minors: new Set(), get: () => undefined }) as never;
const quality = (over: Record<string, unknown> = {}) => world({
  qualityByMember: {
    a: {
      provenanceScore: 30, specificityScore: 20, hygieneScore: 22, completionScore: 12,
      voipOrPumping: false, sybilFlagged: false, chronicLowEffort: false, unverifiedHype: false,
      ...over,
    },
  },
});
const vampire = (over: Record<string, unknown> = {}) => world({
  vampireByMember: {
    a: {
      introsReceived90d: 0, positiveCounterpartVotes90d: 0, asymmetricNegativeVotes90d: 0,
      pitchSignals90d: 0, distinctSelfPromoReports90d: 0, ...over,
    },
  },
});

describe("quality/vampire bands with non-finite evidence", () => {
  test("NaN provenance does not let a VoIP profile escape Q0 quarantine", () => {
    expect(memberQualityBandOf(quality({ provenanceScore: Number.NaN, voipOrPumping: true }), "a" as never))
      .toBe("Q0Quarantine");
  });
  test("Infinity scores are no evidence, not component maxima earning Q3", () => {
    const inf = { provenanceScore: Infinity, specificityScore: Infinity, hygieneScore: Infinity, completionScore: Infinity };
    expect(memberQualityBandOf(quality(inf), "a" as never)).toBe("Q1Probationary");
    expect(memberQualityBandOf(quality({ ...inf, voipOrPumping: true }), "a" as never)).toBe("Q0Quarantine");
  });
  test("ordinary quality evidence is unchanged", () => {
    expect(memberQualityBandOf(quality(), "a" as never)).toBe("Q3HighSignal");
  });
  test("NaN positive votes do not read as VampireClean against a quarantine pattern", () => {
    const w = vampire({ introsReceived90d: 5, positiveCounterpartVotes90d: Number.NaN, asymmetricNegativeVotes90d: 3 });
    expect(memberVampireTierOf(w, "a" as never)).toBe("VampireQuarantined");
  });
  test("ordinary and fail-closed vampire evidence is unchanged", () => {
    expect(memberVampireTierOf(vampire(), "a" as never)).toBe("VampireClean");
    expect(memberVampireTierOf(vampire({ pitchSignals90d: Infinity }), "a" as never)).toBe("VampireQuarantined");
  });
});
