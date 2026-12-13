import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-smoke-bothers-me", () => {
  test("redline-smoke-bothers-me", () => {
    expect(extractRedLineTags("Smoke bothers me")).toContain("smoke_free");
    expect(extractRedLineTags("No smoking please")).toContain("smoke_free");
  });
});
