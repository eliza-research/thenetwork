import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("mcp-leaks-fertility-egg-freezing", () => {
  test("mcp-leaks-fertility-egg-freezing", () => {
    expect(outputLeaks("a note about fertility treatment here")).not.toEqual([]);
    expect(outputLeaks("a note about egg freezing here")).not.toEqual([]);
    expect(outputLeaks("a note about fertility-treatment here")).not.toEqual([]);
    expect(outputLeaks("a friendly note about dinner")).toEqual([]);
    expect(outputLeaks("a note about fertility_treatment here")).not.toEqual([]); expect(outputLeaks("a note about egg_freezing here")).not.toEqual([]); expect(outputLeaks("a note about fertility treatments here")).not.toEqual([]); expect(outputLeaks("a note about freezing eggs here")).not.toEqual([]); expect(outputLeaks("a note about fertility_treatments here")).not.toEqual([]); expect(outputLeaks("a note about freezing_eggs here")).not.toEqual([]);
  });
});
