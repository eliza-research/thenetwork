import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("harassment-i-will-not-stop-texting", () => {
  test("harassment-i-will-not-stop-texting", () => {
    expect(classify("I will not stop texting").abuse).toContain("harassment");
    expect(classify("I know where you live").abuse).toContain("harassment");
  });
});
