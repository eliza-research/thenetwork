import { describe, expect, test } from "vitest";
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
