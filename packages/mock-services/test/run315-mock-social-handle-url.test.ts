import { describe, expect, test } from "vitest";
import { normalizeSocialHandle } from "../src/world/population.ts";

describe("mock-social-handle-url", () => {
  test("mock-social-handle-url", () => {
    expect(normalizeSocialHandle("https://twitter.com/@Jane")).toBe("jane");
    expect(normalizeSocialHandle("@Jane")).toBe("jane");
  });
});
