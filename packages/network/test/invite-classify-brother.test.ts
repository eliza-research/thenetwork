import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("invite-classify-brother", () => {
  test("invite-classify-brother", () => {
    expect(classify("Invite my brother Maya").kind).toBe("invite_friend");
    expect(classify("Invite my friend Maya").kind).toBe("invite_friend");
  });
});
