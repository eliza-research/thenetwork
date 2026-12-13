import { describe, expect, test } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";
describe("venueFeedbackOf vibe", () => {
  test("vibe was off is wrong vibe, vibe was great is not", () => {
    expect(venueFeedbackOf("the vibe was off").venueIssues).toContain("wrong_vibe");
    expect(venueFeedbackOf("the vibe was great").venueIssues).not.toContain("wrong_vibe");
  });
});
