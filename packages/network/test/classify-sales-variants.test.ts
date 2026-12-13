import { describe, expect, test } from "vitest";
import { classify } from "../src/classify.ts";
describe("classify sales variants", () => {
  test("fresh pitch phrasings are sales spam, ordinary follows are not", () => {
    for (const s of ["half off today only", "buy one get one free", "limited-time offer for members",
      "check out my podcast", "follow my instagram", "join my webinar"]) {
      expect(classify(s).abuse, s).toContain("sales_spam");
    }
    expect(classify("I follow my sister on Instagram").abuse).not.toContain("sales_spam");
  });
});
