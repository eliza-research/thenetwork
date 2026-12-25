import { describe, expect, test } from "vitest";
import { feedbackOf } from "../src/classify.ts";

describe("feedbackOf never-negated positive cues", () => {
  test("never clicked/enjoyed/loved reads negative and not again, like didn't click", () => {
    for (const text of [
      "we never clicked",
      "we never really clicked",
      "I never enjoyed it",
      "never loved it",
      "it was never great",
      "we never had fun",
    ]) {
      expect(feedbackOf(text).sentiment, text).toBe("negative");
      expect(feedbackOf(text).again, text).toBe(false);
    }
  });

  test("comparative praise stays positive and again, later negative cue still wins", () => {
    for (const text of [
      "I've never clicked with someone so fast!",
      "I've never enjoyed a date more.",
      "we never loved it more",
      "I never enjoyed it more",
      "we never really loved it more",
      "I never really enjoyed a date more",
      "never really clicked with someone so fast",
      "I've never had a better time",
      "we never had more fun",
      "never had a better date",
    ]) {
      expect(feedbackOf(text).sentiment, text).toBe("positive");
      expect(feedbackOf(text).again, text).toBe(true);
    }
    for (const text of [
      "I've never clicked with him.",
      "I've never clicked with someone so fast! But no chemistry.",
      "we never loved it more, but no chemistry",
      "I never enjoyed it more. No chemistry though.",
      "I never really enjoyed a date more, but no chemistry",
      "never really clicked with someone so fast. No chemistry though.",
      "I've never had a better time, but no chemistry",
      "we never had a good time",
    ]) {
      expect(feedbackOf(text).sentiment, text).toBe("negative");
      expect(feedbackOf(text).again, text).toBe(false);
    }
  });

  test("plain positive and didn't-click controls are unchanged", () => {
    expect(feedbackOf("we clicked").sentiment).toBe("positive");
    expect(feedbackOf("we clicked").again).toBe(true);
    expect(feedbackOf("we didn't click").sentiment).toBe("negative");
    expect(feedbackOf("we didn't click").again).toBe(false);
    expect(feedbackOf("not only clicked, we had fun").sentiment).toBe("positive");
  });
});
