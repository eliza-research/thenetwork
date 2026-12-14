import { describe, expect, test } from "vitest";
import { IDENTITY } from "../tree.ts";

describe("remote git identity", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(IDENTITY)).toBe(true);
  });
});
