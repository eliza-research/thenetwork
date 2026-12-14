import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-dry-venues", () => {
  test("redline-dry-venues", () => {
    expect(extractRedLineTags("Dry venues please")).toContain("strict_sober");
    expect(extractRedLineTags("No bars please")).toContain("strict_sober");
  });
});
