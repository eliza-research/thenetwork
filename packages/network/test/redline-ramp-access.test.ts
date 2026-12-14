import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-ramp-access", () => {
  test("redline-ramp-access", () => {
    expect(extractRedLineTags("Ramp access please")).toContain("wheelchair");
    expect(extractRedLineTags("No stairs please")).toContain("wheelchair");
  });
});
