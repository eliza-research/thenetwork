import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-afternoons-only", () => {
  test("redline-afternoons-only", () => {
    expect(extractRedLineTags("Afternoons only please")).toContain("daytime_only");
    expect(extractRedLineTags("Daytime only please")).toContain("daytime_only");
  });
});
