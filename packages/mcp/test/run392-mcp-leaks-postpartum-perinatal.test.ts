import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-postpartum-perinatal", () => {
  test("mcp-leaks-postpartum-perinatal", () => {
    expect(outputLeaks("a note about postpartum depression here")).not.toEqual([]);
    expect(outputLeaks("a note about perinatal anxiety here")).not.toEqual([]);
    expect(outputLeaks("a note about postpartum-depression here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
    expect(outputLeaks("a note about postpartum here")).not.toEqual([]);
    expect(outputLeaks("a note about perinatal here")).not.toEqual([]);
    expect(outputLeaks("a note about postpartum_depression here")).not.toEqual([]);
    expect(outputLeaks("a note about perinatal_anxiety here")).not.toEqual([]);
  });
});
