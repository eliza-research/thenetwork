import { describe, expect, test } from "vitest";
import { otherAgeStated, reportKindOf } from "../src/reports.ts";

describe("spelled-out upcoming eighteenth birthday", () => {
  test.each([
    "he turns eighteen tomorrow",
    "he will turn eighteen next week",
    "he's turning eighteen tomorrow",
    "she turns eighteen in december",
    "he turns 18 tomorrow",
    "he is turning eighteen tomorrow",
  ])("reads %j as current age 17", (text) => {
    expect(otherAgeStated(text)).toBe(17);
    expect(reportKindOf(text)).toBe("minor");
  });

  test.each([
    "he is eighteen",
    "he turns eighteen tomorrow?",
    "she turns eighteen in December?",
    "he's turning eighteen tomorrow?",
    "he turns 18 next week?",
    "he turns eighteen tomorrow if I remember correctly",
    "he turned eighteen last year",
    "he turns eighteen",
  ])("does not read %j as a minor report", (text) => {
    expect(otherAgeStated(text)).toBeUndefined();
    expect(reportKindOf(text)).not.toBe("minor");
  });
});
