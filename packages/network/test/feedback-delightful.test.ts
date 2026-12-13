import { describe, expect, test } from "vitest";
import { feedbackOf } from "../src/classify.ts";

describe("feedback delightful", () => {
  test("delightful and a delight are positive feedback", () => {
    expect(feedbackOf("She was delightful").sentiment).toBe("positive");
    expect(feedbackOf("What a delight").sentiment).toBe("positive");
    expect(feedbackOf("Had a good time").sentiment).toBe("positive");
  });
});
