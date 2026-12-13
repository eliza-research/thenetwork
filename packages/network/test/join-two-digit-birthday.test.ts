import { describe, expect, test } from "vitest";
import { parseJoinText } from "../service/service.ts";

describe("two-digit-year birthdays", () => {
  test("asks which date an ambiguous two-digit-year birthday is", () => {
    const parsed = parseJoinText("Sam, 05/12/92", [], true, 20261212);
    expect(parsed.age).toBeUndefined();
    expect(parsed.birthDate).toBeUndefined();
    expect(parsed.unclearDate).toEqual({
      monthFirst: "May 12, 1992",
      dayFirst: "December 5, 1992",
      monthFirstKey: 19920512,
      dayFirstKey: 19921205,
    });
  });

  test("keeps the month open without inventing a name or ignoring a stated child age", () => {
    const date = parseJoinText("born 05-12-92", [], true, 20261212);
    expect(date.name).toBeUndefined();
    expect(date.unclearDate?.dayFirstKey).toBe(19921205);
    expect(parseJoinText("Sam, 29, 05/12/92", [], true, 20261212)).toEqual({ name: "Sam" });
    expect(parseJoinText("Sam, 15, 05/12/92", [], true, 20261212)).toEqual({ name: "Sam" });
    expect(parseJoinText("Sam, 34, 05/12/92", [], true, 20261212).unclearDate?.dayFirstKey).toBe(19921205);
    expect(parseJoinText("Sam, 12, 05/12/92", [], true, 20261212).age).toBe(12);
  });

  test("does not expand a year in either century or an impossible date", () => {
    for (const answer of ["Sam, 05/12/10", "Sam, 05/12/26", "Sam, 02/30/92"]) {
      expect(parseJoinText(answer, [], true, 20261212)).toEqual({ name: "Sam" });
    }
  });

  test("stores an unambiguous two-digit-year birthday", () => {
    expect(parseJoinText("Sam, 03/15/92", [], true, 20261212).birthDate).toBe(19920315);
    expect(parseJoinText("Sam, 15/03/92", [], true, 20261212).birthDate).toBe(19920315);
    expect(parseJoinText("Sam, 05/05/92", [], true, 20261212).birthDate).toBe(19920505);
  });

  test("stores an unambiguous day-first four-digit-year birthday", () => {
    expect(parseJoinText("Sam, 31/12/1992", [], true, 20261212).birthDate).toBe(19921231);
    expect(parseJoinText("Sam, 15/03/1992", [], true, 20261212).birthDate).toBe(19920315);
    expect(parseJoinText("Sam, 29/02/1992", [], true, 20261212).birthDate).toBe(19920229);
    expect(parseJoinText("Sam, 29/02/2011", [], true, 20261212).birthDate).toBeUndefined();
    expect(parseJoinText("Sam, 05/12/1992", [], true, 20261212).birthDate).toBeUndefined();
  });
});
