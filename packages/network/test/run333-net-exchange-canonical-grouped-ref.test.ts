import { describe, expect, test } from "vitest";
import { canonicalExchangeRef } from "../src/exchange.ts";

describe("net-exchange-canonical-grouped-ref", () => {
  test("net-exchange-canonical-grouped-ref", () => {
    expect(canonicalExchangeRef("ex - abcd efgh ijkl")).toBe("EX-ABCDEFGHIJKL");
    expect(canonicalExchangeRef("EX-ABCDEFGHIJKL")).toBe("EX-ABCDEFGHIJKL"); expect(canonicalExchangeRef("EX-ABCD")).toBeUndefined();
  });
});
