import { describe, expect, test } from "vitest";
import { CITY_LAUNCH_STAGES, SHARED_SELF_SERVICE_PLATFORMS } from "../src/city-registry.ts";

describe("marketing city registry tables", () => {
  test("launch stages and shared platforms cannot be mutated through their exports", () => {
    expect(Object.isFrozen(CITY_LAUNCH_STAGES)).toBe(true);
    expect(Object.isFrozen(SHARED_SELF_SERVICE_PLATFORMS)).toBe(true);
    expect(Object.isFrozen(SHARED_SELF_SERVICE_PLATFORMS[0])).toBe(true);
    expect(() => {
      (CITY_LAUNCH_STAGES as string[]).push("live_everywhere");
    }).toThrow();
    expect(CITY_LAUNCH_STAGES).toContain("live_matching");
  });
});
