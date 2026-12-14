import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-he-listened-well", () => {
  test("feedback-he-listened-well", () => {
    expect(feedbackOf("He listened well").sentiment).toBe("positive");
    expect(feedbackOf("Easy to talk to").sentiment).toBe("positive");
  });
});
