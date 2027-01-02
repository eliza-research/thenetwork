import { describe, expect, test } from "vitest";
import { parseJoinText } from "../service/service.ts";
import { birthDateAnswer } from "../src/classify.ts";

const DAY_KEY = 20261213;

describe("birthDateAnswer year-first separators", () => {
  test("slash and dot year-first dates read like the dashed ISO form", () => {
    expect(birthDateAnswer("1990-05-04", DAY_KEY)).toBe(19900504);
    expect(birthDateAnswer("1990/05/04", DAY_KEY)).toBe(19900504);
    expect(birthDateAnswer("1990.05.04", DAY_KEY)).toBe(19900504);
  });

  test("an incomplete date still does not read", () => {
    expect(birthDateAnswer("1990/05", DAY_KEY)).toBeUndefined();
    expect(birthDateAnswer("not a date", DAY_KEY)).toBeUndefined();
  });
});

test.each(["1990/05.04", "1990.05/04", "1990/13/04", "1990.02.29"])("rejects mixed or invalid year-first dates: %s", text => {
  expect(birthDateAnswer(text, DAY_KEY)).toBeUndefined();
});

test.each(["2010-03-15", "2010/03/15", "2010.03.15"])("reads %s beside the name and asks again for a conflicting age", date => {
  expect(parseJoinText(`Sam, ${date}`, [], true, DAY_KEY)).toEqual({ name: "Sam", birthDate: 20100315, age: 16 });
  expect(parseJoinText(`Sam, 24, ${date}`, [], true, DAY_KEY)).toEqual({ name: "Sam", ageConflict: true });
});

test("keeps the younger reading the day before the thirteenth birthday", () => {
  expect(parseJoinText("Lee, 13, born 2013-12-14", [], true, DAY_KEY)).toEqual({ name: "Lee", birthDate: 20131214, age: 12 });
});
