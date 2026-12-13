import { describe, expect, test } from "vitest";
import { PUBLIC_DISCOVERY_ENDPOINTS } from "../src/discovery.ts";

describe("public discovery endpoints freeze", () => {
  test("the endpoint table is frozen", () => {
    expect(Object.isFrozen(PUBLIC_DISCOVERY_ENDPOINTS)).toBe(true);
    expect(() => (PUBLIC_DISCOVERY_ENDPOINTS as Record<string, string>).githubUsersBase = "https://evil.example").toThrow();
    expect(PUBLIC_DISCOVERY_ENDPOINTS.githubUsersBase).toContain("api.github.com");
  });
});
