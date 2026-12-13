import { describe, expect, test } from "vitest";
import { feedbackOf } from "../src/classify.ts";

describe("feedback time flew", () => {
  test("time flew and easy conversation are positive feedback", () => {
    expect(feedbackOf("Time flew").sentiment).toBe("positive");
    expect(feedbackOf("Easy conversation").sentiment).toBe("positive");
    expect(feedbackOf("The conversation flowed").sentiment).toBe("positive");
    expect(feedbackOf("Had a good time").sentiment).toBe("positive");
  });
});
