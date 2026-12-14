import { describe, expect, test } from "vitest";
import { mergeStateRows } from "../src/sources/real.ts";

describe("mergeStateRows boolean columns", () => {
  test("an unknown boolean is not on in every row", () => {
    expect(mergeStateRows([{ matching: true }, { matching: null }])?.matching).toBe(false);
    expect(mergeStateRows([{ matching: false }, { matching: null }])?.matching).toBe(false);
    expect(mergeStateRows([{ matching: true }, {}])?.matching).toBe(false);
  });

  test("booleans present in every row keep their merge", () => {
    expect(mergeStateRows([{ matching: true }, { matching: true }])?.matching).toBe(true);
    expect(mergeStateRows([{ matching: true }, { matching: false }])?.matching).toBe(false);
  });
});
