import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-mental-illness-psychiatric", () => {
  test("mcp-leaks-mental-illness-psychiatric", () => {
    expect(outputLeaks("a note about mental illness here")).not.toEqual([]);
    expect(outputLeaks("a note about psychiatric diagnosis here")).not.toEqual([]);
    expect(outputLeaks("a note about mental-illness here")).not.toEqual([]);
    expect(outputLeaks("a note about mental_illness here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
  });
});
