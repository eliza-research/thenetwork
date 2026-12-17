import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-probation-parole-hearing", () => {
  test("mcp-leaks-probation-parole-hearing", () => {
    expect(outputLeaks("a note about probation officer here")).not.toEqual([]);
    expect(outputLeaks("a note about parole hearing here")).not.toEqual([]);
    expect(outputLeaks("a note about probation-officer here")).not.toEqual([]);
    expect(outputLeaks("a note about probation_officer here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
  });
});
