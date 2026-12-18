import { describe, expect, test } from "vitest";
import { countArg } from "../src/report-args.ts";

describe("countArg", () => {
  test("reads a plain count, including zero", () => {
    expect(countArg("14")).toBe(14);
    expect(countArg("0")).toBe(0);
    expect(countArg("1.5")).toBe(1.5);
    expect(countArg("500", { integer: true })).toBe(500);
  });

  test("refuses a blank, mistyped, negative or non-finite count instead of reading it as 0 or NaN", () => {
    expect(countArg("")).toBeUndefined();
    expect(countArg("  ")).toBeUndefined();
    expect(countArg(undefined)).toBeUndefined();
    expect(countArg("abc")).toBeUndefined();
    expect(countArg("-3")).toBeUndefined();
    expect(countArg("Infinity")).toBeUndefined();
  });

  test("a whole-number count refuses a fraction", () => {
    expect(countArg("2.5", { integer: true })).toBeUndefined();
  });
});
