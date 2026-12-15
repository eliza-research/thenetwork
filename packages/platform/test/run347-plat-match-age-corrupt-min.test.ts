import { describe, expect, test } from "vitest";
import { canMatchInApp } from "../src/age.ts";

describe("plat-match-age-corrupt-min", () => {
  test("plat-match-age-corrupt-min", () => {
    expect(canMatchInApp(30, { minMatchAge: Number.NaN })).toBe(false);
    expect(canMatchInApp(30, { minMatchAge: -5 })).toBe(false);
    expect(canMatchInApp(30, { minMatchAge: 18 })).toBe(true);
    expect(canMatchInApp(17, { minMatchAge: 18 })).toBe(false);
  });
  test("run350 follow-up", () => {
    expect(canMatchInApp(30, { minMatchAge: 18.5 })).toBe(false);
    expect(canMatchInApp(30, { minMatchAge: 100000 })).toBe(false);
  });
});

