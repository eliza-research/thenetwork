// spec/judgmentRun.md, "Story: Review the strongest possible matches in order"
import type { LLM } from "@thenetwork/core";
import { describe, expect, test } from "vitest";
import {
  alwaysDeepReviewWasEnabled,
  initial,
  passAvailable,
  step,
  stepCompletedRunStaysClosed,
  stepDeepReviewFollowsRubric,
} from "../../core/src/generated/judgmentRun.ts";
import { runEngine } from "../src/engine.ts";
import { RUBRIC_KEYS } from "../src/judgeDeep.ts";
import { randomWorld } from "../src/testkit.ts";

function makeOrderedJudgeLLM(calls: string[]): LLM {
  const rubricScores = Object.fromEntries(RUBRIC_KEYS.map(k => [k, 4]));
  return {
    async chat(messages) {
      const text = messages.map(m => m.content).join("\n");
      if (text.includes("steelman_for")) {
        calls.push("deep");
        return JSON.stringify({
          steelman_for: "Strong shared interest and clear availability.",
          steelman_against: "Could still be busy this week.",
          reasoning: "Both members fit well on stated interests and goals.",
          rubric: rubricScores,
          verdict: "yes",
          match_probability: 0.85,
        });
      }
      if (text.includes("mutual_value")) {
        calls.push("rubric");
        const refs = [...new Set(text.match(/\b[PV]\d+\b/g) ?? ["P1", "P2"])];
        return JSON.stringify({
          reasoning: "Strong mutual fit.",
          fit: 4,
          mutual_value: 4,
          capacity_realism: 4,
          timing: 4,
          social_comfort: 4,
          red_flags: 1,
          certainty: 4,
          dealbreaker: false,
          verdict: "yes",
          match_probability: 0.85,
          why: Object.fromEntries(refs.map(r => [r, "Good shared interest."])),
        });
      }
      calls.push("screen");
      const refs = [...new Set(text.match(/\bP\d+\b/g) ?? ["P1", "P2"])];
      return JSON.stringify({
        reasoning: "Both members align on location and interests.",
        dealbreaker: false,
        verdict: "yes",
        match_probability: 0.85,
        accept_probability: Object.fromEntries(refs.map(r => [r, 0.85])),
      });
    },
  };
}

describe("judgmentRun ordered passes and gating", () => {
  test("state machine enforces rubric requirement, screen -> rubric -> deep ordering, and terminal completion", () => {
    const on = { enabled: true, limit: 2, supported: true };
    const off = { enabled: false, limit: 2, supported: true };
    const zero = { enabled: true, limit: 0, supported: true };
    const unsupported = { enabled: true, limit: 2, supported: false };

    expect(passAvailable(on)).toBe(true);
    expect(passAvailable(off)).toBe(false);
    expect(passAvailable(zero)).toBe(false);
    expect(passAvailable(unsupported)).toBe(false);

    // Disabled rubric completes immediately even when screen is enabled
    const skipped = step(initial, { type: "configureRun", rubricOption: off, screenOption: on });
    expect(skipped.phase).toBe("Complete");
    expect(stepCompletedRunStaysClosed(skipped, step(skipped, { type: "finishScreen" }))).toBe(true);

    // Rubric only (screen disabled) -> Rubric -> Complete (deep disabled)
    const noScreen = step(initial, { type: "configureRun", rubricOption: on, screenOption: off });
    expect(noScreen.phase).toBe("Rubric");
    const doneNoDeep = step(noScreen, { type: "finishRubric", deepOption: off });
    expect(doneNoDeep.phase).toBe("Complete");
    expect(alwaysDeepReviewWasEnabled(doneNoDeep)).toBe(true);

    // Full path: Screening -> Rubric -> DeepReview -> Complete
    const s1 = step(initial, { type: "configureRun", rubricOption: on, screenOption: on });
    expect(s1.phase).toBe("Screening");
    const s2 = step(s1, { type: "finishScreen" });
    expect(s2.phase).toBe("Rubric");
    const s3 = step(s2, { type: "finishRubric", deepOption: on });
    expect(s3.phase).toBe("DeepReview");
    expect(alwaysDeepReviewWasEnabled(s3)).toBe(true);
    expect(stepDeepReviewFollowsRubric(s2, s3)).toBe(true);
    const s4 = step(s3, { type: "finishDeepReview" });
    expect(s4.phase).toBe("Complete");
    expect(stepCompletedRunStaysClosed(s4, step(s4, { type: "finishDeepReview" }))).toBe(true);
  });

  test("runEngine executes Screen -> Rubric -> Deep in order and skips disabled passes", async () => {
    const input = randomWorld({ seed: 1, members: 40, minors: false });

    // 1. All three passes enabled -> screen calls occur before rubric calls, which occur before deep calls
    const allCalls: string[] = [];
    const full = await runEngine(
      input,
      {
        seed: 1,
        judge: {
          enabled: true,
          topK: 2,
          groupTopK: 0,
          screen: { enabled: true, topK: 2, groupTopK: 0 },
          deep: { enabled: true, topK: 1 },
        },
      },
      { llm: makeOrderedJudgeLLM(allCalls) },
    );
    expect(full.runLog.judge.screen?.calls).toBeGreaterThan(0);
    expect(full.runLog.judge.calls).toBeGreaterThan(0);
    expect(full.runLog.judge.deep?.calls).toBeGreaterThan(0);
    const firstScreen = allCalls.indexOf("screen");
    const lastScreen = allCalls.lastIndexOf("screen");
    const firstRubric = allCalls.indexOf("rubric");
    const lastRubric = allCalls.lastIndexOf("rubric");
    const firstDeep = allCalls.indexOf("deep");
    expect(firstScreen).toBeGreaterThanOrEqual(0);
    expect(lastScreen).toBeLessThan(firstRubric);
    expect(lastRubric).toBeLessThan(firstDeep);

    // 2. Rubric disabled -> zero LLM calls even if screen and deep are enabled
    const disabledCalls: string[] = [];
    await runEngine(
      input,
      {
        seed: 1,
        judge: {
          enabled: false,
          topK: 2,
          groupTopK: 0,
          screen: { enabled: true, topK: 2, groupTopK: 0 },
          deep: { enabled: true, topK: 1 },
        },
      },
      { llm: makeOrderedJudgeLLM(disabledCalls) },
    );
    expect(disabledCalls).toEqual([]);

    // 3. Screen disabled, deep disabled -> rubric only
    const rubricOnlyCalls: string[] = [];
    await runEngine(
      input,
      {
        seed: 1,
        judge: {
          enabled: true,
          topK: 2,
          groupTopK: 0,
          screen: { enabled: false, topK: 2, groupTopK: 0 },
          deep: { enabled: false, topK: 1 },
        },
      },
      { llm: makeOrderedJudgeLLM(rubricOnlyCalls) },
    );
    expect(rubricOnlyCalls.length).toBeGreaterThan(0);
    expect(new Set(rubricOnlyCalls)).toEqual(new Set(["rubric"]));
  });
});
