import { describe, expect, test } from "vitest";
import { cellMiles } from "../src/packs/dating/zips.ts";

describe("eng-cell-miles-nan-coords", () => {
  test("eng-cell-miles-nan-coords", () => {
    expect(cellMiles({ id: "a", lat: Number.NaN, lon: 0 }, { id: "b", lat: 0, lon: 0 })).toBe(Infinity); expect(cellMiles({ id: "a", lat: Number.NaN, lon: 0 }, { id: "a", lat: Number.NaN, lon: 0 })).toBe(Infinity);
    expect(cellMiles({ id: "a", lat: 0, lon: 0 }, { id: "a", lat: 0, lon: 0 })).toBe(0);
  });
});
