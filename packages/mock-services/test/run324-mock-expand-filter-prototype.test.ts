import { describe, expect, test } from "vitest";
import { expandMockServiceFilter } from "../src/state.ts";

describe("mock-expand-filter-prototype", () => {
  test("mock-expand-filter-prototype", () => {
    expect([...expandMockServiceFilter("constructor")]).toEqual(["constructor"]);
    expect(expandMockServiceFilter("email").has("resend")).toBe(true);
  });
});
