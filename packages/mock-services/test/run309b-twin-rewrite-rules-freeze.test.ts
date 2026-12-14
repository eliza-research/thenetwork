import { describe, expect, test } from "vitest";
import { BUILTIN_TWIN_REWRITE_RULES } from "../src/twin-fetch.ts";

describe("builtin twin rewrite rules", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(BUILTIN_TWIN_REWRITE_RULES)).toBe(true);
    expect(Object.isFrozen(BUILTIN_TWIN_REWRITE_RULES[0])).toBe(true);
  });
});
