import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("invite-classify-father", () => {
  test("invite-classify-father", () => {
    expect(classify("Invite my father Maya").kind).toBe("invite_friend");
    expect(classify("Invite my friend Maya").kind).toBe("invite_friend");
  });
});
