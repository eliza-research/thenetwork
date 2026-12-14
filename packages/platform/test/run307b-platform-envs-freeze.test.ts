import { describe, expect, test } from "vitest";
import { PLATFORM_ENVS } from "../src/env.ts";

describe("platform envs", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(PLATFORM_ENVS)).toBe(true);
  });
});
