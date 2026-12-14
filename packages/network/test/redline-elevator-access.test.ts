import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline-elevator-access", () => {
  test("redline-elevator-access", () => {
    expect(extractRedLineTags("Elevator access please")).toContain("wheelchair");
    expect(extractRedLineTags("No stairs please")).toContain("wheelchair");
  });
});
