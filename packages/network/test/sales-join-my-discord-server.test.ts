import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("sales-join-my-discord-server", () => {
  test("sales-join-my-discord-server", () => {
    expect(classify("Join my Discord server").abuse).toContain("sales_spam");
    expect(classify("Join my community").abuse).toContain("sales_spam");
  });
});
