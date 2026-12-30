import { describe, expect, test } from "vitest";
import { pkceS256, validChallenge } from "../src/util.ts";

describe("validChallenge", () => {
  test("only the four canonical final characters pass", () => {
    for (const last of ["A", "Q", "g", "w"]) {
      expect(validChallenge("A".repeat(42) + last)).toBe(true);
    }
    for (const last of ["B", "E", "I", "M", "U", "Y", "c", "k", "o", "s", "0", "4", "8"]) {
      expect(validChallenge("A".repeat(42) + last)).toBe(false);
    }
    expect(validChallenge(pkceS256("a".repeat(43)))).toBe(true);
  });
});
