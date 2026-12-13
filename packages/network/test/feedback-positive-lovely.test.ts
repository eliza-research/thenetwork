import { describe, expect, test } from "vitest";
import { feedbackOf } from "../src/classify.ts";
describe("feedbackOf lovely/delight", () => {
  test("lovely and delight feedback is positive", () => {
    expect(feedbackOf("it was lovely").sentiment).toBe("positive");
    expect(feedbackOf("she was a delight").sentiment).toBe("positive");
    expect(feedbackOf("had a lovely evening, it was lovely").sentiment).toBe("positive");
    expect(feedbackOf("it was not lovely").sentiment).not.toBe("positive");
  });
});
