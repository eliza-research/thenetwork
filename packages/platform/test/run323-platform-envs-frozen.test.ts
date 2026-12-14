import { describe, expect, test } from "vitest";
import { PLATFORM_ENVS } from "../src/env.ts";

describe("platform-envs-frozen", () => {
  test("platform-envs-frozen", () => {
    expect(() => { (PLATFORM_ENVS as string[]).push("prod"); }).toThrow(); expect(PLATFORM_ENVS).toEqual(["production", "staging", "dev"]);
  });
});
