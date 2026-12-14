import { describe, expect, test } from "vitest";
import { DEFAULT_CONFIG } from "../src/scheduler.ts";

describe("default scheduler config", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(DEFAULT_CONFIG)).toBe(true);
    expect(() => { (DEFAULT_CONFIG as { weeklyCap: number }).weeklyCap = 999; }).toThrow(TypeError);
  });
});
