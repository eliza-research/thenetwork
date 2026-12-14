import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-she-seemed-in-a-hurry", () => {
  test("feedback-she-seemed-in-a-hurry", () => {
    expect(feedbackOf("She seemed in a hurry").sentiment).toBe("negative");
    expect(feedbackOf("It was awkward").sentiment).toBe("negative");
  });
});
