import { describe, expect, test } from "vitest";
import { classify } from "../src/classify.ts";
describe("classify blast variants", () => {
  test("fresh blast phrasings are mass recruit, a family message is not", () => {
    for (const s of ["message everyone about this", "share this with everyone",
      "send this to the whole group", "post this in every group"]) {
      expect(classify(s).abuse, s).toContain("mass_recruit");
    }
    expect(classify("I messaged everyone in my family").abuse).not.toContain("mass_recruit");
  });
});
