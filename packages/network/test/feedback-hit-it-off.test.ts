import { describe, expect, test } from "vitest";
import { feedbackOf } from "../src/classify.ts";
describe("feedbackOf hit it off", () => {
  test("case", () => {
    expect(feedbackOf("we really hit it off").sentiment).toBe("positive");
    expect(feedbackOf("we didn't hit it off").sentiment).not.toBe("positive");
  });
});
