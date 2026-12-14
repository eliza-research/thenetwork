import { describe, expect, test } from "vitest";
import { TEEN_WORLD } from "../src/generator.ts";

describe("teen world shares", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(TEEN_WORLD)).toBe(true);
  });
});
