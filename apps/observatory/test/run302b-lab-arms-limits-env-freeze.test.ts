import { describe, expect, test } from "vitest";
import { LAB_ARMS, LAB_ENV_KEYS, LAB_LIMITS, labEnv } from "../src/lab.ts";

describe("lab arms/limits/env freeze", () => {
  test("the arms, limits and env allowlist are frozen", () => {
    expect(Object.isFrozen(LAB_ARMS)).toBe(true);
    expect(Object.isFrozen(LAB_LIMITS)).toBe(true);
    expect(Object.isFrozen(LAB_ENV_KEYS)).toBe(true);
    expect(() => (LAB_ENV_KEYS as unknown as string[]).push("ANTHROPIC_API_KEY")).toThrow();
    expect(labEnv({ PATH: "/bin", ANTHROPIC_API_KEY: "secret" })).toEqual({ PATH: "/bin" });
    expect(LAB_LIMITS.maxQueued).toBe(20);
  });
});
