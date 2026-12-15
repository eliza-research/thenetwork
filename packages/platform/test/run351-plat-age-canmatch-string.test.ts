import { describe, expect, test } from "vitest";
import { canMatchInApp } from "../src/age.ts";

describe("plat-age-canmatch-string", () => {
  test("plat-age-canmatch-string", () => {
    expect(canMatchInApp("30", { minMatchAge: 18 })).toBe(true);
    expect(canMatchInApp("17", { minMatchAge: 18 })).toBe(false);
    expect(canMatchInApp("banana", { minMatchAge: 18 })).toBe(false);
  });
});
