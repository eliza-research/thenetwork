import { describe, expect, test } from "vitest";
import { brandIds } from "../src/brands.ts";

describe("design-system brand ids", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(brandIds)).toBe(true);
  });
});
