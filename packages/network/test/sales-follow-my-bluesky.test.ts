import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("sales-follow-my-bluesky", () => {
  test("sales-follow-my-bluesky", () => {
    expect(classify("Follow my bluesky").abuse).toContain("sales_spam");
    expect(classify("Check out my course").abuse).toContain("sales_spam");
  });
});
