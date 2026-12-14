import { describe, expect, test } from "vitest";
import { HARNESS } from "../../gen/harness.ts";

describe("gen harness reserved names", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(HARNESS)).toBe(true);
  });
});
