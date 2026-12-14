import { describe, expect, test } from "vitest";
import { TARGET_PRESETS } from "../presets.ts";

describe("remote target presets", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(TARGET_PRESETS)).toBe(true);
    expect(Object.isFrozen(TARGET_PRESETS.node)).toBe(true);
  });
});
