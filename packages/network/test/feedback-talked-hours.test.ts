import { describe, expect, test } from "vitest";
import { feedbackOf } from "../src/classify.ts";

describe("feedback talked hours", () => {
  test("talked for hours / conversation flowed is positive", () => {
    expect(feedbackOf("We talked for hours").sentiment).toBe("positive");
    expect(feedbackOf("The conversation flowed").sentiment).toBe("positive");
    expect(feedbackOf("It was great").sentiment).toBe("positive");
  });
});
