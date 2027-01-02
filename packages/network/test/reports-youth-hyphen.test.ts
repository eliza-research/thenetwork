import { describe, expect, test } from "vitest";
import { otherAgeStated, reportKindOf } from "../src/reports.ts";

describe("hyphenated youth markers in counterpart age reports", () => {
  test.each([
    "she's a high-school senior",
    "my date is a middle-school student",
    "he is in high-school",
    "she is under-age",
    "he's a senior in high-school",
  ])("reads %j as a minor report", (text) => {
    expect(otherAgeStated(text)).toBe(17);
    expect(reportKindOf(text)).toBe("minor");
  });

  test.each([
    "she's a high-school teacher",
    "my date is a high-school counselor",
    "he graduated from high-school",
  ])("does not read %j as a minor report", (text) => {
    expect(otherAgeStated(text)).toBeUndefined();
    expect(reportKindOf(text)).not.toBe("minor");
  });
});
