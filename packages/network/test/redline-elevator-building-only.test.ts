import { describe, expect, test } from "vitest";
import { classify, consentOf, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("redline elevator building only", () => {
  test("redline elevator building only", () => {
    expect(extractRedLineTags("Elevator building only please")).toContain("wheelchair");
    expect(extractRedLineTags("No stairs please")).toContain("wheelchair");
  });
});
