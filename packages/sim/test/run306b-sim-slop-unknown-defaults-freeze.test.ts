import { describe, expect, test } from "vitest";
import { UNKNOWN_DEFAULTS } from "../src/apps/slop/visible.ts";

describe("slop unknown defaults", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(UNKNOWN_DEFAULTS)).toBe(true);
  });
});
