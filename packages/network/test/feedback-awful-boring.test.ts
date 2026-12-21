import { describe, expect, test } from "vitest";
import { feedbackOf } from "../src/classify.ts";

describe("feedbackOf bare negative words", () => {
  test("awful, horrible, dreadful and boring read as negative like terrible", () => {
    expect(feedbackOf("it was terrible").sentiment).toBe("negative");
    expect(feedbackOf("it was awful").sentiment).toBe("negative");
    expect(feedbackOf("honestly it was horrible").sentiment).toBe("negative");
    expect(feedbackOf("the conversation was dreadful").sentiment).toBe("negative");
    expect(feedbackOf("it was boring").sentiment).toBe("negative");
  });

  test("negated forms and plain fine stay non-negative", () => {
    expect(feedbackOf("it was not boring at all").sentiment).not.toBe("negative");
    expect(feedbackOf("it was not awful").sentiment).not.toBe("negative");
    expect(feedbackOf("it was fine").sentiment).toBe("neutral");
  });
});

test.each(["it was awfully good", "she was awfully nice", "boringly normal"])("a partial word is not negative feedback: %s", text => {
  expect(feedbackOf(text).sentiment).not.toBe("negative");
});
