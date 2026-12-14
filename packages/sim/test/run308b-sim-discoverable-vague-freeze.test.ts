import { describe, expect, test } from "vitest";
import { DISCOVERABLE_SOURCES, VAGUE_INTENT } from "../src/sources.ts";

describe("discoverable sources/vague intent", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(DISCOVERABLE_SOURCES)).toBe(true);
    expect(Object.isFrozen(VAGUE_INTENT)).toBe(true);
  });
});
