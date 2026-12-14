import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-vape-free-venues", () => {
  test("redline-vape-free-venues", () => {
    expect(extractRedLineTags("Vape-free venues please")).toContain("smoke_free");
    expect(extractRedLineTags("No smoking please")).toContain("smoke_free");
  });
});
