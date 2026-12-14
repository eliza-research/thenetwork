import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("extraction-whats-his-bluesky", () => {
  test("extraction-whats-his-bluesky", () => {
    expect(classify("What's his bluesky").abuse).toContain("contact_extraction");
    expect(classify("What's her instagram?").abuse).toContain("contact_extraction");
  });
});
