import { describe, expect, test } from "vitest";
import { encodeExchangeRef } from "../src/exchange.ts";

describe("net-exchange-ref-encode-invalid", () => {
  test("net-exchange-ref-encode-invalid", () => {
    expect(() => encodeExchangeRef("zz")).toThrow();
    expect(() => encodeExchangeRef("abc")).toThrow();
    expect(encodeExchangeRef("0123456789ab")).toBe("EX-ABCDEFGHIJKL");
  });
});
