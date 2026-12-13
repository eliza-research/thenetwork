import { describe, expect, test } from "vitest";
import { feedbackOf } from "../src/classify.ts";
describe("feedbackOf no spark", () => {
  test("case", () => {
    expect(feedbackOf("there was no spark").sentiment).toBe("negative");
    expect(feedbackOf("felt no connection").sentiment).toBe("negative");
    expect(feedbackOf("we clicked").sentiment).toBe("positive");
  });
});
