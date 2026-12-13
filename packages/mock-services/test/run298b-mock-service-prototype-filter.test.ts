import { describe, expect, it } from "vitest";
import { expandMockServiceFilter, mockServiceMatches } from "../src/state.ts";

describe("mock service prototype-named filters", () => {
  it("treats constructor and __proto__ as ordinary unknown services", () => {
    expect([...expandMockServiceFilter("constructor")]).toEqual(["constructor"]);
    expect([...expandMockServiceFilter("__proto__")]).toEqual(["__proto__"]);
    expect(mockServiceMatches("constructor", "x")).toBe(false);
    expect(mockServiceMatches("__proto__", "x")).toBe(false);
  });
  it("still expands and matches real groups", () => {
    expect(expandMockServiceFilter("social").has("instagram")).toBe(true);
    expect(mockServiceMatches("social", "instagram")).toBe(true);
    expect(mockServiceMatches("ops", "elevenlabs")).toBe(true);
  });
});
