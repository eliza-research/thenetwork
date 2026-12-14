import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("invite-classify-flatmate", () => {
  test("invite-classify-flatmate", () => {
    expect(classify("Invite my flatmate Maya").kind).toBe("invite_friend");
    expect(classify("Invite my friend Maya").kind).toBe("invite_friend");
  });
});
