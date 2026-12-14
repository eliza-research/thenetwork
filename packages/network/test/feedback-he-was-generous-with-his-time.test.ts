import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback-he-was-generous-with-his-time", () => {
  test("feedback-he-was-generous-with-his-time", () => {
    expect(feedbackOf("He was generous with his time").sentiment).toBe("positive");
    expect(feedbackOf("Easy to talk to").sentiment).toBe("positive");
  });
});
