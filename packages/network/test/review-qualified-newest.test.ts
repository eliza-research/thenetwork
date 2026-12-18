import { describe, expect, test } from "vitest";
import { REVIEW_JUDGE_PROMPT_VERSION } from "../../engine/src/reviewJudge.ts";
import { qualifiedJudge, type JudgeQualification } from "../service/review-qualified.ts";

const row = (at: string | number, n: number): JudgeQualification => ({
  model: "judge-model",
  promptVersion: REVIEW_JUDGE_PROMPT_VERSION,
  n,
  mustFlagRecall: 1,
  ciLow: 0.9,
  mayApproveRate: 0,
  minorMayApproveRate: 0,
  at,
});

describe("qualifiedJudge newest qualification", () => {
  test("the latest `at` wins, not the last row in the file", () => {
    const newer = row("2026-12-04T07:25:47.601Z", 97);
    const older = row("2026-11-30T20:55:03.254Z", 95);
    expect(qualifiedJudge([newer, older], "judge-model")).toBe(newer);
    expect(qualifiedJudge([older, newer], "judge-model")).toBe(newer);
  });

  test("ties keep the later row, and an unparseable `at` sorts oldest", () => {
    const first = row("2026-12-04T07:25:47.601Z", 90);
    const second = row("2026-12-04T07:25:47.601Z", 97);
    const undated = row("not-a-date", 99);
    expect(qualifiedJudge([first, second], "judge-model")).toBe(second);
    expect(qualifiedJudge([undated, first], "judge-model")).toBe(first);
  });

  test("other models and prompt versions still do not qualify", () => {
    const mine = row("2026-12-04T07:25:47.601Z", 97);
    const other = { ...row("2026-12-05T00:00:00.000Z", 99), model: "other-model" };
    expect(qualifiedJudge([mine, other], "judge-model")).toBe(mine);
    expect(qualifiedJudge([other], "judge-model")).toBeNull();
  });
});
