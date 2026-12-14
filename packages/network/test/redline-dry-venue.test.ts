import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-dry-venue", () => {
  test("redline-dry-venue", () => {
    expect(extractRedLineTags("Dry venue please")).toContain("strict_sober");
    expect(extractRedLineTags("Strictly sober please")).toContain("strict_sober");
  });
});
