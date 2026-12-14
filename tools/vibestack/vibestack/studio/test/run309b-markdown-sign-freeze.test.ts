import { describe, expect, test } from "vitest";
import { SIGN } from "../src/markdown.ts";

describe("studio markdown diff signs", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(SIGN)).toBe(true);
  });
});
