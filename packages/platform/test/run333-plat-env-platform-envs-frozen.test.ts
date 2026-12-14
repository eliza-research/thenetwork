import { describe, expect, test } from "vitest";
import { PLATFORM_ENVS } from "../src/env.ts";

describe("plat-env-platform-envs-frozen", () => {
  test("plat-env-platform-envs-frozen", () => {
    expect(Object.isFrozen(PLATFORM_ENVS)).toBe(true);
    expect([...PLATFORM_ENVS]).toEqual(["production", "staging", "dev"]);
  });
});
