import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-genetic-testing-dna-results", () => {
  test("mcp-leaks-genetic-testing-dna-results", () => {
    expect(outputLeaks("a note about genetic testing here")).not.toEqual([]);
    expect(outputLeaks("a note about dna results here")).not.toEqual([]);
    expect(outputLeaks("a note about genetic-testing here")).not.toEqual([]);
    expect(outputLeaks("a note about genetic_testing here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
  });
});
