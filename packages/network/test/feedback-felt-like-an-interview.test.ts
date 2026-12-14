import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-felt-like-an-interview", () => {
  test("feedback-felt-like-an-interview", () => {
    expect(feedbackOf("Felt like an interview").sentiment).toBe("negative");
    expect(feedbackOf("It was awkward").sentiment).toBe("negative");
  });
});
