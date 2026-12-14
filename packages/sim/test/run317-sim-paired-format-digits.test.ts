import { describe, expect, test } from "vitest";
import { pairedLine } from "../src/paired.ts";

describe("sim-paired-format-digits", () => {
  test("sim-paired-format-digits", () => {
    expect(pairedLine([1, 2], [2, 4], -1)).toContain("diff/seed");
    expect(pairedLine([1, 2], [2, 4], Number.NaN)).toContain("diff/seed");
  });
});
