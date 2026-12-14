import { describe, expect, test } from "vitest";
import { ALLOWED_CATEGORIES } from "../src/network.ts";

describe("allowed categories", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(ALLOWED_CATEGORIES)).toBe(true);
  });
});
