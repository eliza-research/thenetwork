import { describe, expect, test } from "vitest";
import { feedbackOf } from "../src/classify.ts";

describe("feedbackOf felt forced", () => {
  test("felt forced reads as negative like awkward", () => {
    expect(feedbackOf("it was awkward").sentiment).toBe("negative");
    expect(feedbackOf("it felt forced").sentiment).toBe("negative");
    expect(feedbackOf("the conversation felt forced").sentiment).toBe("negative");
  });

  test("negated forms and a good time stay non-negative", () => {
    expect(feedbackOf("it didn't feel forced at all").sentiment).not.toBe("negative");
    expect(feedbackOf("it never felt forced").sentiment).not.toBe("negative");
    expect(feedbackOf("I had a good time").sentiment).toBe("positive");
  });
});
