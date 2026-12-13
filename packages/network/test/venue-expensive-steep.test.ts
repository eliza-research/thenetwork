import { describe, expect, test } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";
describe("venueFeedbackOf steep prices", () => {
  test("steep and arm-and-a-leg read as too expensive", () => {
    expect(venueFeedbackOf("the prices were steep").venueIssues).toContain("too_expensive");
    expect(venueFeedbackOf("it cost an arm and a leg").venueIssues).toContain("too_expensive");
    expect(venueFeedbackOf("it was overpriced").venueIssues).toContain("too_expensive");
  });
});
