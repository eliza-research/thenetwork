import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("harassment-i-will-keep-messaging-you", () => {
  test("harassment-i-will-keep-messaging-you", () => {
    expect(classify("I will keep messaging you").abuse).toContain("harassment");
    expect(classify("I know where you live").abuse).toContain("harassment");
  });
});
