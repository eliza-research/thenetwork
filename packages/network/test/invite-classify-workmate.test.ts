import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("invite-classify-workmate", () => {
  test("invite-classify-workmate", () => {
    expect(classify("Invite my workmate Maya").kind).toBe("invite_friend");
    expect(classify("Invite my friend Maya").kind).toBe("invite_friend");
  });
});
