import { describe, expect, test } from "vitest";
import { HELD_ERRORS } from "../src/sources/service.ts";

describe("held errors", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(HELD_ERRORS)).toBe(true);
  });
});
