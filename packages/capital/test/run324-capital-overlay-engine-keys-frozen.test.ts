import { describe, expect, test } from "vitest";
import { OVERLAY_ENGINE_KEYS } from "../src/levers.ts";

describe("capital-overlay-engine-keys-frozen", () => {
  test("capital-overlay-engine-keys-frozen", () => {
    expect(() => (OVERLAY_ENGINE_KEYS as unknown as string[]).push("weights")).toThrow(); expect([...OVERLAY_ENGINE_KEYS]).toEqual(["judge"]);
    expect(OVERLAY_ENGINE_KEYS).toContain("judge");
  });
});
