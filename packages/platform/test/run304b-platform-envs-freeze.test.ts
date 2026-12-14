import { describe, expect, test } from "vitest";
import { PLATFORM_ENVS } from "../src/env.ts";

describe("platform envs freeze", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(PLATFORM_ENVS)).toBe(true);
    expect(() => (PLATFORM_ENVS as string[]).push("prod")).toThrow();
    expect(PLATFORM_ENVS).toEqual(["production", "staging", "dev"]);
  });
});
