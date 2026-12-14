import { describe, expect, test } from "vitest";
import { samplePages } from "../src/pages/samples.ts";

describe("sample pages", () => {
  test("cannot be mutated through the export", () => {
    expect(samplePages.length).toBeGreaterThan(0);
    expect(Object.isFrozen(samplePages)).toBe(true);
    expect(Object.isFrozen(samplePages[0])).toBe(true);
    expect(() => (samplePages as unknown[]).push({})).toThrow(TypeError);
  });
});
