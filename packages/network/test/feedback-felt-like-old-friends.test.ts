import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-felt-like-old-friends", () => {
  test("feedback-felt-like-old-friends", () => {
    expect(feedbackOf("It felt like old friends").sentiment).toBe("positive");
    expect(feedbackOf("We clicked").sentiment).toBe("positive");
  });
});
