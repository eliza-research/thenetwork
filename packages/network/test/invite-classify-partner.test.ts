import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("invite-classify-partner", () => {
  test("invite-classify-partner", () => {
    expect(classify("Invite my partner Maya").kind).toBe("invite_friend");
    expect(classify("Invite my friend Maya").kind).toBe("invite_friend");
  });
});
