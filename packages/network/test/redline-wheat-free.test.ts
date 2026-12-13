import { describe, expect, test } from "vitest";
import { classify, consentOf, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline wheat free", () => {
  test("redline wheat free", () => {
    expect(extractRedLineTags("Wheat-free please")).toContain("gluten_free");
    expect(extractRedLineTags("Gluten-free please")).toContain("gluten_free");
  });
});
