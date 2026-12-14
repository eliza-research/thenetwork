import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-before-sunset", () => {
  test("redline-before-sunset", () => {
    expect(extractRedLineTags("Before sunset please")).toContain("daytime_only");
    expect(extractRedLineTags("Daytime only please")).toContain("daytime_only");
  });
});
