import { describe, expect, it } from "vitest";
import { SPANISH_MONTHS } from "../src/replies.ts";

describe("SPANISH_MONTHS September abbreviation", () => {
  it("reads set like sep", () => {
    expect(SPANISH_MONTHS.set).toBe(9);
    expect(SPANISH_MONTHS.sep).toBe(9);
    expect(SPANISH_MONTHS.septiembre).toBe(9);
  });
});
