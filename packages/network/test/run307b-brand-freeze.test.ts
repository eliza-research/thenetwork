import { describe, expect, test } from "vitest";
import { NTWRK_BRAND } from "../src/copy.ts";

describe("network brand", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(NTWRK_BRAND)).toBe(true);
  });
});
