import { describe, expect, test } from "bun:test";
import { parseJoinText } from "../service/service.ts";

describe("two-digit-year birthdays", () => {
  test("asks which date an ambiguous two-digit-year birthday is", () => {
    const parsed = parseJoinText("Sam, 05/12/92", undefined, true, 20261212);
    expect(parsed.birthDate).toBeUndefined();
    expect(parsed.unclearDate).toEqual({
      monthFirst: "May 12, 1992",
      dayFirst: "December 5, 1992",
      monthFirstKey: 19920512,
      dayFirstKey: 19921205,
    });
  });

  test("stores an unambiguous two-digit-year birthday", () => {
    expect(parseJoinText("Sam, 15/03/92", undefined, true, 20261212).birthDate).toBe(19920315);
    expect(parseJoinText("Sam, 05/05/92", undefined, true, 20261212).birthDate).toBe(19920505);
  });
});
