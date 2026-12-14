import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-fragrance-free", () => {
  test("redline-fragrance-free", () => {
    expect(extractRedLineTags("Fragrance-free please")).toContain("smoke_free");
    expect(extractRedLineTags("No smoking please")).toContain("smoke_free");
  });
});
