import { describe, expect, test } from "vitest";
import { detectUnderageText } from "../src/constants.ts";

describe("underage school levels", () => {
  test("6th-8th grade and elementary school are minor, college is not", () => {
    expect(detectUnderageText("I'm in 8th grade").isMinor).toBe(true);
    expect(detectUnderageText("I'm in seventh grade").isMinor).toBe(true);
    expect(detectUnderageText("I'm in elementary school").isMinor).toBe(true);
    expect(detectUnderageText("I'm in college").isMinor).toBe(false);
  });
});
