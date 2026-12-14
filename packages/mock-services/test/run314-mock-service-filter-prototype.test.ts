import { describe, expect, test } from "vitest";
import { expandMockServiceFilter, mockServiceMatches } from "../src/state.ts";

describe("mock-service-filter-prototype", () => {
  test("mock-service-filter-prototype", () => {
    expect([...expandMockServiceFilter("toString")]).toEqual(["tostring"]);
    expect(mockServiceMatches("social", "x")).toBe(true);
  });
});
