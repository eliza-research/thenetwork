import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-felt-relaxed-with-her", () => {
  test("feedback-felt-relaxed-with-her", () => {
    expect(feedbackOf("Felt relaxed with her").sentiment).toBe("positive");
    expect(feedbackOf("Easy to talk to").sentiment).toBe("positive");
  });
});
