import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("sales-follow-my-patreon", () => {
  test("sales-follow-my-patreon", () => {
    expect(classify("Follow my patreon").abuse).toContain("sales_spam");
    expect(classify("Check out my course").abuse).toContain("sales_spam");
  });
});
