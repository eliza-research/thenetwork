import { describe, expect, test } from "vitest";
import { overlap } from "../src/paired.ts";

describe("overlap blank entries", () => {
  test("blanks are ignored and padded values match", () => {
    expect(overlap([""], ["a"])).toBe(0);
    expect(overlap([" a ", ""], ["a"])).toBe(1);
    expect(overlap([], [])).toBe(1);
  });
});
