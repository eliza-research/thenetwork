import { describe, expect, test } from "vitest";
import { lowestAge } from "../src/age.ts";

describe("plat-lowest-age-string", () => {
  test("plat-lowest-age-string", () => {
    expect(lowestAge("17", 25)).toBe(17);
    expect(lowestAge("banana", 25)).toBe(25);
    expect(lowestAge(30, 25)).toBe(25);
  });
});
