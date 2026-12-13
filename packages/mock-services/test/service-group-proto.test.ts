import { describe, expect, it } from "vitest";
import { expandMockServiceFilter, mockServiceMatches } from "../src/state.ts";
describe("mock service group names", () => {
  it("constructor and __proto__ are plain service names, not groups", () => {
    expect([...expandMockServiceFilter("constructor")]).toEqual(["constructor"]);
    expect([...expandMockServiceFilter("__proto__")]).toEqual(["__proto__"]);
    expect(mockServiceMatches("constructor", "x")).toBe(false);
    expect(mockServiceMatches("social", "x")).toBe(true);
  });
});
