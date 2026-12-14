import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-mocktails-only", () => {
  test("redline-mocktails-only", () => {
    expect(extractRedLineTags("Mocktails only please")).toContain("strict_sober");
    expect(extractRedLineTags("Strictly sober please")).toContain("strict_sober");
  });
});
