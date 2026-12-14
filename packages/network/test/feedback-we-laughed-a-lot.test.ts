import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-we-laughed-a-lot", () => {
  test("feedback-we-laughed-a-lot", () => {
    expect(feedbackOf("We laughed a lot").sentiment).toBe("positive");
    expect(feedbackOf("Easy to talk to").sentiment).toBe("positive");
  });
});
