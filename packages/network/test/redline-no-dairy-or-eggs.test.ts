import { describe, expect, test } from "vitest";
import { classify, consentOf, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline no dairy or eggs", () => {
  test("redline no dairy or eggs", () => {
    expect(extractRedLineTags("No dairy or eggs please")).toContain("severe_allergen");
    expect(extractRedLineTags("I have a dairy allergy")).toContain("severe_allergen");
  });
});
