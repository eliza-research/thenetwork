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
    "he turned 18 last year",
    "he turns eighteen",
  ])("does not read %j as a minor report", (text) => {
    expect(otherAgeStated(text)).toBeUndefined();
    expect(reportKindOf(text)).not.toBe("minor");
  });

  test.each([
    "he turned seventeen last year",
    "she turned 17 last year",
    "my date turned 17 last year",
  ])("reads %j as current age 17", (text) => {
    expect(otherAgeStated(text)).toBe(17);
    expect(reportKindOf(text)).toBe("minor");
  });

  test.each([
    ["he turned sixteen last year", 17],
    ["she turned 15 last year", 16],
  ])("still ages %j by one year below adult age", (text, age) => {
    expect(otherAgeStated(text)).toBe(age);
    expect(reportKindOf(text)).toBe("minor");
  });

  test.each([
    "he turned 17 a year ago",
    "my date turned 17 a year ago",
    "he turned seventeen a year ago",
    "he turned 17 last yr",
    "he turned 17 last-year",
    "he turned 17 late last year",
    "he turned 17 early last year",
    "he turned 17 12 months ago",
    "he turned seventeen twelve months ago",
  ])("reads synonymous past-birthday tail %j as current age 17", (text) => {
    expect(otherAgeStated(text)).toBe(17);
    expect(reportKindOf(text)).toBe("minor");
  });

  test.each([
    ["he turned 16 a year ago", 17],
    ["she turned sixteen 12 months ago", 17],
    ["he turned 15 late last year", 16],
  ])("still ages synonymous tail %j by one year below adult age", (text, age) => {
    expect(otherAgeStated(text)).toBe(age);
    expect(reportKindOf(text)).toBe("minor");
  });

  test.each([
    "he turned 18 a year ago",
    "he turned eighteen last yr",
    "he turned 18 12 months ago",
  ])("does not read adult synonymous tail %j as a minor report", (text) => {
    expect(otherAgeStated(text)).toBeUndefined();
    expect(reportKindOf(text)).not.toBe("minor");
  });

  test.each([
    "he turned 17 13 months ago",
    "he turned 17 24 months ago",
    "she turned 15 99 months ago",
  ])("does not read over-a-year digit tail %j as a minor report", (text) => {
    expect(otherAgeStated(text)).toBeUndefined();
    expect(reportKindOf(text)).not.toBe("minor");
  });

  test.each([
    ["my date is 16, whether he admits it or not", 16],
    ["she's 15, unless she lied", 15],
  ])("still reads plain report %j with a trailing condition as a minor", (text, age) => {
    expect(otherAgeStated(text)).toBe(age);
    expect(reportKindOf(text)).toBe("minor");
  });
});
