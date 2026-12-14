import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-lactose-free", () => {
  test("redline-lactose-free", () => {
    expect(extractRedLineTags("Lactose-free please")).toContain("severe_allergen");
    expect(extractRedLineTags("I have a milk allergy")).toContain("severe_allergen");
  });
});
