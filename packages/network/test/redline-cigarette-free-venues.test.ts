import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-cigarette-free-venues", () => {
  test("redline-cigarette-free-venues", () => {
    expect(extractRedLineTags("Cigarette-free venues please")).toContain("smoke_free");
    expect(extractRedLineTags("No smoking please")).toContain("smoke_free");
  });
});
