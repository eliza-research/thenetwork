import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-no-alcohol-venues", () => {
  test("redline-no-alcohol-venues", () => {
    expect(extractRedLineTags("No-alcohol venues please")).toContain("strict_sober");
    expect(extractRedLineTags("Strictly sober please")).toContain("strict_sober");
  });
});
