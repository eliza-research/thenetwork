import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-no-red-meat", () => {
  test("redline-no-red-meat", () => {
    expect(extractRedLineTags("No red meat please")).toContain("vegetarian");
    expect(extractRedLineTags("No meat please")).toContain("vegetarian");
  });
});
