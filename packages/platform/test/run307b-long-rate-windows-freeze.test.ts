import { describe, expect, test } from "vitest";
import { LONG_RATE_WINDOWS } from "../src/store.ts";

describe("long rate windows", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(LONG_RATE_WINDOWS)).toBe(true);
  });
});
