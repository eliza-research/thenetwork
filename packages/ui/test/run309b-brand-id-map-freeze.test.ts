import { describe, expect, test } from "vitest";
import { brandIdFor } from "../src/brand/landing.ts";

describe("brand id map", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(brandIdFor)).toBe(true);
  });
});
