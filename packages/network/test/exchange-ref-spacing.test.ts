import { describe, expect, test } from "vitest";
import { canonicalExchangeRef } from "../src/exchange.ts";

describe("canonicalExchangeRef internal spacing", () => {
  test("spacing around the hyphen and grouped code letters read like the canonical ref", () => {
    expect(canonicalExchangeRef("EX-ABCDEFGHIJKL")).toBe("EX-ABCDEFGHIJKL");
    expect(canonicalExchangeRef("EX - ABCDEFGHIJKL")).toBe("EX-ABCDEFGHIJKL");
    expect(canonicalExchangeRef("EX- ABCDEFGHIJKL")).toBe("EX-ABCDEFGHIJKL");
    expect(canonicalExchangeRef("ex - abcd efgh ijkl")).toBe("EX-ABCDEFGHIJKL");
  });

  test("malformed references still do not read", () => {
    expect(canonicalExchangeRef("EX ABCDEFGHIJKL")).toBeUndefined();
    expect(canonicalExchangeRef("EX-ABCDEFGHIJK")).toBeUndefined();
    expect(canonicalExchangeRef("EX-ABCDEFGHIJKLM")).toBeUndefined();
    expect(canonicalExchangeRef("EX-ABCDEFGHIJKZ")).toBeUndefined();
  });
});
