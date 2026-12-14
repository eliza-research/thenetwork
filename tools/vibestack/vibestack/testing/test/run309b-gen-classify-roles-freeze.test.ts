import { describe, expect, test } from "vitest";
import { ROLES } from "../../gen/classify.ts";

describe("gen classify roles", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(ROLES)).toBe(true);
  });
});
