import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("blast-invite-everyone-in-your-group", () => {
  test("blast-invite-everyone-in-your-group", () => {
    expect(classify("Invite everyone in your group").abuse).toContain("mass_recruit");
    expect(classify("Share my link").abuse).toContain("mass_recruit");
  });
});
