import { describe, expect, test } from "vitest";
import { isBlankCardChildren } from "../src/components/Card.tsx";

describe("ui-card-blank-children", () => {
  test("ui-card-blank-children", () => {
    expect(isBlankCardChildren("")).toBe(true);
    expect(isBlankCardChildren("   ")).toBe(true);
    expect(isBlankCardChildren([" ", ""])).toBe(true);
    expect(isBlankCardChildren("\u200B")).toBe(true);
    expect(isBlankCardChildren("Hello")).toBe(false);
    expect(isBlankCardChildren([" ", "Hello"])).toBe(false);
    expect(isBlankCardChildren([null, " "])).toBe(true);
    expect(isBlankCardChildren([null, "Hello"])).toBe(false);
  });
});
