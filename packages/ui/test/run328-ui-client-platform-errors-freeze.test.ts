import { describe, expect, test } from "vitest";
import { platformErrors } from "../src/api/client.ts";

describe("ui-client-platform-errors-freeze", () => {
  test("ui-client-platform-errors-freeze", () => {
    expect(Object.isFrozen(platformErrors)).toBe(true); expect(() => { (platformErrors as Record<string, string>).rate_limited = "unknown"; }).toThrow(); expect(platformErrors.rate_limited).toBe("rate_limited");
  });
});
