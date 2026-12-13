import { describe, expect, test } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";

describe("venue too hot cold", () => {
  test("temperature complaints are venue issues", () => {
    expect(venueFeedbackOf("It was way too hot in there").venueIssues).toContain("wrong_vibe");
    expect(venueFeedbackOf("It was freezing inside").venueIssues).toContain("wrong_vibe");
    expect(venueFeedbackOf("It was not too hot in there").venueIssues).not.toContain("wrong_vibe");
  });
});
