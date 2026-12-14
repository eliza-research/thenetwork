import { describe, expect, test } from "vitest";
import { DEFAULTS, SHIMMED } from "../project.ts";

describe("remote project defaults/shimmed commands", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(DEFAULTS)).toBe(true);
    expect(Object.isFrozen(DEFAULTS.include)).toBe(true);
    expect(Object.isFrozen(DEFAULTS.outputs)).toBe(true);
    expect(Object.isFrozen(SHIMMED)).toBe(true);
  });
});
