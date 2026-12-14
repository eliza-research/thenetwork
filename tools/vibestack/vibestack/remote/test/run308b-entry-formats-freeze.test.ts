import { describe, expect, test } from "vitest";
import { ENTRY_FORMATS } from "../packs.ts";

describe("pack entry formats", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(ENTRY_FORMATS)).toBe(true);
  });
});
