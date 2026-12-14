import { describe, expect, test } from "vitest";
import { CITIES } from "../src/cities.ts";

describe("launch city specs", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(CITIES)).toBe(true);
  });
});
