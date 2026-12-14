import { describe, expect, test } from "vitest";
import { HELD_ERRORS } from "../src/sources/service.ts";

describe("observatory held errors freeze", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(HELD_ERRORS)).toBe(true);
    expect(() => (HELD_ERRORS as Record<string, string>).minor = "sent").toThrow();
    expect(HELD_ERRORS.minor).toContain("under 18");
  });
});
