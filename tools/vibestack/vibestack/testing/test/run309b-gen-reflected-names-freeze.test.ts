import { describe, expect, test } from "vitest";
import { REFLECTED } from "../../gen/kinds.ts";

describe("gen reflected reserved names", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(REFLECTED)).toBe(true);
  });
});
