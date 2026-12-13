import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-in-bed-by-ten", () => {
  test("redline-in-bed-by-ten", () => {
    expect(extractRedLineTags("I am in bed by 10")).toContain("daytime_only");
    expect(extractRedLineTags("Daytime only please")).toContain("daytime_only");
  });
});
