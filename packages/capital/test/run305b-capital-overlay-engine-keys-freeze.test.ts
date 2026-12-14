import { describe, expect, test } from "vitest";
import { OVERLAY_ENGINE_KEYS } from "../src/levers.ts";

describe("overlay engine keys", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(OVERLAY_ENGINE_KEYS)).toBe(true);
    expect(() => (OVERLAY_ENGINE_KEYS as unknown as string[]).push("x")).toThrow(TypeError);
  });
});
