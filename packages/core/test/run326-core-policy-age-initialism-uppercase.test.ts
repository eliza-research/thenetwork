import { describe, expect, test } from "vitest";
import { normalizeAgeInitialism } from "../src/policy.ts";

describe("core-policy-age-initialism-uppercase", () => {
  test("core-policy-age-initialism-uppercase", () => {
    expect(normalizeAgeInitialism("i am 15 Y.O. today")).toBe("i am 15 y/o. today");
    expect(normalizeAgeInitialism("i am 15 y.o. today")).toBe("i am 15 y/o. today");
  });
});
