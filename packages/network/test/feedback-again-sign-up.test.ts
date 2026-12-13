import { describe, expect, test } from "vitest";
import { feedbackOf } from "../src/classify.ts";
describe("feedbackOf again sign up", () => {
  test("case", () => {
    expect(feedbackOf("sign me up for the next one").again).toBe(true);
    expect(feedbackOf("count me in for next time").again).toBe(true);
    expect(feedbackOf("don't sign me up").again).toBe(false);
  });
});
