import { describe, expect, test } from "vitest";
import { formatPartialGroupTwoPersonPivot } from "../src/copy.ts";
describe("formatPartialGroupTwoPersonPivot blank slots", () => {
  test("blank when/venue fall back instead of empty slots", () => {
    expect(formatPartialGroupTwoPersonPivot(" ", "  ")).toContain("one-on-one soon at a public spot?");
    expect(formatPartialGroupTwoPersonPivot("Friday", "the park")).toContain("one-on-one Friday at the park?");
  });
});
