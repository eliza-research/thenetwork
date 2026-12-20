import { describe, expect, test } from "vitest";
import { feedbackOf } from "../src/classify.ts";

describe("feedbackOf one-sided", () => {
  test("one-sided reads as negative like awkward", () => {
    expect(feedbackOf("it was awkward").sentiment).toBe("negative");
    expect(feedbackOf("the conversation was one-sided").sentiment).toBe("negative");
    expect(feedbackOf("it felt one sided").sentiment).toBe("negative");
  });

  test("negated forms and a good time stay non-negative", () => {
    expect(feedbackOf("it wasn't one-sided").sentiment).not.toBe("negative");
    expect(feedbackOf("it was not one-sided at all").sentiment).not.toBe("negative");
    expect(feedbackOf("I had a good time").sentiment).toBe("positive");
  });
});
