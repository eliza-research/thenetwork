import { describe, expect, test } from "vitest";
import { colorNames } from "../tokens.ts";

describe("design token color names", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(colorNames)).toBe(true);
  });
});
