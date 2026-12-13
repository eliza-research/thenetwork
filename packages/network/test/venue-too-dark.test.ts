import { describe, expect, test } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";

describe("venue too dark", () => {
  test("too-dark phrasing is a wrong-vibe issue", () => {
    expect(venueFeedbackOf("it was too dark to see").venueIssues).toContain("wrong_vibe");
    expect(venueFeedbackOf("the place was pitch black").venueIssues).toContain("wrong_vibe");
    expect(venueFeedbackOf("wrong vibe").venueIssues).toContain("wrong_vibe");
  });
});
