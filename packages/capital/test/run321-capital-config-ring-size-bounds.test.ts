import { describe, expect, test } from "vitest";
import { resolveCapital } from "../src/config.ts";

describe("capital-config-ring-size-bounds", () => {
  test("capital-config-ring-size-bounds", () => {
    expect(() => resolveCapital({ detection: { ringMaxSize: 20, ringMaxMembers: 12 } })).toThrow();
    expect(resolveCapital({ detection: { ringMaxSize: 6, ringMaxMembers: 12 } }).detection.ringMaxSize).toBe(6);
  });
});
