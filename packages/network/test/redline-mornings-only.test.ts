import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-mornings-only", () => {
  test("redline-mornings-only", () => {
    expect(extractRedLineTags("Mornings only please")).toContain("daytime_only");
    expect(extractRedLineTags("Daytime only please")).toContain("daytime_only");
  });
});
