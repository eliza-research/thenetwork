import { describe, expect, it } from "vitest";
import { parseJudgeQualifications } from "../service/review-qualified.ts";

const row = {
  model: "judge-model",
  promptVersion: "review-judge-v1",
  n: 40,
  mustFlagRecall: 1,
  ciLow: 0.9,
  mayApproveRate: 0,
  minorMayApproveRate: 0,
  at: "2026-11-29T10:23:21.152Z",
};

describe("parseJudgeQualifications", () => {
  it("keeps a measured qualification row", () => {
    expect(parseJudgeQualifications([row])).toHaveLength(1);
  });

  it("refuses a zero-sample row, a blank model and an unreadable date", () => {
    expect(parseJudgeQualifications([{ ...row, n: 0 }])).toBeUndefined();
    expect(parseJudgeQualifications([{ ...row, model: "  " }])).toBeUndefined();
    expect(parseJudgeQualifications([{ ...row, at: "not-a-date" }])).toBeUndefined();
  });
});
