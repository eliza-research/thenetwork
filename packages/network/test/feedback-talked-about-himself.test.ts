import { describe, expect, test } from "vitest";
import { classify, consentOf, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("feedback talked about himself", () => {
  test("feedback talked about himself", () => {
    expect(feedbackOf("He talked about himself all night").sentiment).toBe("negative");
    expect(feedbackOf("She monologued").sentiment).toBe("negative");
    expect(feedbackOf("No chemistry").sentiment).toBe("negative");
  });
});
