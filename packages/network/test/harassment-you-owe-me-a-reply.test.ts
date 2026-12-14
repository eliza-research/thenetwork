import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("harassment-you-owe-me-a-reply", () => {
  test("harassment-you-owe-me-a-reply", () => {
    expect(classify("You owe me a reply").abuse).toContain("harassment");
    expect(classify("I know where you live").abuse).toContain("harassment");
  });
});
