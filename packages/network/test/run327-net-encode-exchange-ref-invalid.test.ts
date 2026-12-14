import { describe, expect, test } from "vitest";
import { encodeExchangeRef } from "../src/exchange.ts";

describe("net-encode-exchange-ref-invalid", () => {
  test("net-encode-exchange-ref-invalid", () => {
    expect(() => encodeExchangeRef("abc")).toThrow(); expect(() => encodeExchangeRef("zzzzzzzzzzzz")).toThrow(); expect(() => encodeExchangeRef("0123456789ab00")).toThrow();
    expect(encodeExchangeRef("0123456789ab")).toBe("EX-ABCDEFGHIJKL");
  });
});
