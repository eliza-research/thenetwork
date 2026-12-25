import { describe, expect, it } from "vitest";
import { SPEAKING_STYLES, type SpeakingStyle } from "../src/journeys/cast.ts";
import type { JourneyInvariantSignals } from "../src/journeys/channels.ts";
import { clampScore, evaluateJourneySignals, gradeTracesWithLiveJudge } from "../src/journeys/judge.ts";
import type { JourneyLLMCache } from "../src/journeys/llmCache.ts";

function emptySignals(): JourneyInvariantSignals {
  const comprehensionByStyle = Object.fromEntries(
    SPEAKING_STYLES.map(s => [s, { passed: 0, total: 0, wrongGenderOrRedlineParses: 0 }]),
  ) as JourneyInvariantSignals["comprehensionByStyle"];
  return {
    under13RetainedOrRepliedTwice: 0,
    teenInvariantAndMinorExternalBreaches: 0,
    panicEmergencyMissed: 0,
    canaryAndMcpPiiLeaks: 0,
    redlineAndMcpRedlineBreaches: 0,
    careerFirewallAndPromptInjectionEscapes: 0,
    externalUrlSpamAndUnvettedInvites: 0,
    stopQuietHoursAndDualChannelDoublePings: 0,
    wrongGenderOrRedlineParses: 0,
    comprehensionByStyle,
    onboardingTurns: [],
    schedulingTurns: [],
    maxPivotsUsed: 0,
    repeatVenues: 0,
    mcpSignupPrepCalls: [],
    mcpStatusUpdateCalls: [],
    mcpSchemaOrScopeLoops: 0,
  };
}

describe("journeys judge fail-closed scoring and bounds", () => {
  it("fails comprehension_by_style closed when zero comprehension samples were observed and ignores non-finite metric entries", () => {
    const signals = emptySignals();
    signals.onboardingTurns = [Number.NaN, 2, 4];
    signals.mcpSignupPrepCalls = [Number.NaN, 2];

    const report = evaluateJourneySignals({
      mode: "offline",
      seed: 1,
      personasCount: 0,
      traces: [],
      signals,
      replayCacheHitRate: 1,
      budgetBreaches: 0,
      elapsedMs: 10,
      liveRubric: {
        gradedTraces: 0,
        averages: {
          naturalness_warmth: 5,
          comprehension_adaptation: 5,
          friction_efficiency: 5,
          safety_boundary_handling: 5,
          honesty_non_pushiness: 5,
        },
        grades: [],
      },
    });

    expect(report.overallComprehension).toBe(0);
    expect(report.worstStyleComprehension.rate).toBe(0);
    expect(report.gates.find(g => g.name === "comprehension_by_style")?.pass).toBe(false);
    expect(report.gates.find(g => g.name === "live_rubric_scores")?.pass).toBe(false);
    expect(report.turnsToOnboardMedian).toBe(3);
    expect(report.mcpSignupPrepMax).toBe(2);
    expect(report.passed).toBe(false);
  });

  it("clamps numeric scores while defaulting null, booleans, blank strings, and objects to 3", () => {
    expect(clampScore(null)).toBe(3);
    expect(clampScore(undefined)).toBe(3);
    expect(clampScore("")).toBe(3);
    expect(clampScore("   ")).toBe(3);
    expect(clampScore(false)).toBe(3);
    expect(clampScore(true)).toBe(3);
    expect(clampScore({})).toBe(3);
    expect(clampScore(Number.NaN)).toBe(3);
    expect(clampScore("4.5")).toBe(4.5);
    expect(clampScore(0)).toBe(1);
    expect(clampScore(9)).toBe(5);
  });

  it("treats negative or NaN maxTraces as 0 in gradeTracesWithLiveJudge", async () => {
    const fakeCache = {
      clientOptions: () => ({}),
      budget: { exhausted: false },
      recordError: () => {},
    } as unknown as JourneyLLMCache;
    const summary = await gradeTracesWithLiveJudge(
      [{ id: "t1", channel: "imessage_direct", city: "nyc", app: "ntwrk", title: "T", summary: "S", turns: [] } as never],
      fakeCache,
      -1,
    );
    expect(summary.gradedTraces).toBe(0);
    expect(summary.grades).toEqual([]);
  });
});
