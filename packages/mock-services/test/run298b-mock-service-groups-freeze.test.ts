import { describe, expect, it } from "vitest";
import { MOCK_SERVICE_GROUPS, mockServiceMatches } from "../src/state.ts";

describe("MOCK_SERVICE_GROUPS freeze", () => {
  it("the groups and their lists are frozen and still match", () => {
    expect(Object.isFrozen(MOCK_SERVICE_GROUPS)).toBe(true);
    expect(Object.values(MOCK_SERVICE_GROUPS).every((g) => Object.isFrozen(g))).toBe(true);
    expect(() => (MOCK_SERVICE_GROUPS.social as unknown as string[]).push("stripe")).toThrow();
    expect(mockServiceMatches("social", "instagram")).toBe(true);
    expect(mockServiceMatches("social", "stripe")).toBe(false);
  });
});
