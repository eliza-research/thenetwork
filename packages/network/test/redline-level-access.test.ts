import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-level-access", () => {
  test("redline-level-access", () => {
    expect(extractRedLineTags("Level access please")).toContain("wheelchair");
    expect(extractRedLineTags("No stairs please")).toContain("wheelchair");
  });
});
