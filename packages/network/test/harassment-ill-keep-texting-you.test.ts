import { describe, expect, test } from "vitest";
import { classify, extractRedLineTags, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

describe("harassment-ill-keep-texting-you", () => {
  test("harassment-ill-keep-texting-you", () => {
    expect(classify("I'll keep texting you").abuse).toContain("harassment");
    expect(classify("I know where you live").abuse).toContain("harassment");
  });
});
