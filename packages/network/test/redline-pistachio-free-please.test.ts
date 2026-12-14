import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-pistachio-free-please", () => {
  test("redline-pistachio-free-please", () => {
    expect(extractRedLineTags("Pistachio-free please")).toContain("severe_allergen");
    expect(extractRedLineTags("I have a pistachio allergy")).toContain("severe_allergen");
  });
});
