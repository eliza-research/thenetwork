import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-early-nights", () => {
  test("redline-early-nights", () => {
    expect(extractRedLineTags("Early nights only please")).toContain("daytime_only");
    expect(extractRedLineTags("No late nights please")).toContain("daytime_only");
  });
});
