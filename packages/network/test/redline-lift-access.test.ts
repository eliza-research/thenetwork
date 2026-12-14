import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-lift-access", () => {
  test("redline-lift-access", () => {
    expect(extractRedLineTags("Lift access please")).toContain("wheelchair");
    expect(extractRedLineTags("No stairs please")).toContain("wheelchair");
  });
});
