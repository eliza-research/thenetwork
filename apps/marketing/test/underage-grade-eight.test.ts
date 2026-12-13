import { describe, expect, test } from "vitest";
import { detectUnderageText } from "../src/constants.ts";

describe("underage grade phrasing", () => {
  test("grade-number and in-high-school phrasing is a minor", () => {
    expect(detectUnderageText("I'm in grade 8").isMinor).toBe(true);
    expect(detectUnderageText("I'm a grade 10 student").isMinor).toBe(true);
    expect(detectUnderageText("I'm in high school").isMinor).toBe(true);
    expect(detectUnderageText("I'm in college").isMinor).toBe(false);
  });
});
