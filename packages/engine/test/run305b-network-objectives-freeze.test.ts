import { describe, expect, test } from "vitest";
import { OBJECTIVES, objectiveById } from "../src/packs/network/taxonomy.ts";

describe("network objectives", () => {
  test("cannot be mutated through the export", () => {
    expect(OBJECTIVES.length).toBeGreaterThan(0);
    expect(objectiveById.get(OBJECTIVES[0].id)).toBe(OBJECTIVES[0]);
    expect(Object.isFrozen(OBJECTIVES)).toBe(true);
    expect(Object.isFrozen(OBJECTIVES[0])).toBe(true);
    expect(() => (OBJECTIVES as unknown[]).push({})).toThrow(TypeError);
    expect(() => (objectiveById as Map<string, unknown>).clear()).toThrow(TypeError);
  });
});
