import { describe, expect, test } from "vitest";
import { reportKindOf } from "../src/reports.ts";
describe("reportKindOf lying tails", () => {
  test("relationship and photo deception read as lying", () => {
    for (const s of ["he is in a relationship", "she used someone else's photos", "his photos were ten years old", "he lied"]) {
      expect(reportKindOf(s), s).toBe("lying");
    }
  });
  test("controls: single and recent photos are not lying", () => {
    expect(reportKindOf("she is single and kind")).toBe("other");
    expect(reportKindOf("his photos were recent")).toBe("other");
  });
});
