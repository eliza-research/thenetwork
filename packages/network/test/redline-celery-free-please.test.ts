import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-celery-free-please", () => {
  test("redline-celery-free-please", () => {
    expect(extractRedLineTags("Celery-free please")).toContain("severe_allergen");
    expect(extractRedLineTags("I have a celery allergy")).toContain("severe_allergen");
  });
});
