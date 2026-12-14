import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-she-seemed-disinterested", () => {
  test("feedback-she-seemed-disinterested", () => {
    expect(feedbackOf("She seemed disinterested").sentiment).toBe("negative");
    expect(feedbackOf("It was awkward").sentiment).toBe("negative");
  });
});
