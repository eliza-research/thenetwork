import { describe, expect, test } from "vitest";
import { venueFeedbackOf } from "../src/classify.ts";

describe("venue line out door", () => {
  test("line/queue out the door is too crowded", () => {
    expect(venueFeedbackOf("There was a line out the door").venueIssues).toContain("too_crowded");
    expect(venueFeedbackOf("Queue out the door").venueIssues).toContain("too_crowded");
    expect(venueFeedbackOf("It was packed").venueIssues).toContain("too_crowded");
  });
});
