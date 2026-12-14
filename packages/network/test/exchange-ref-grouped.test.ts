import { describe, expect, test } from "vitest";
import { canonicalExchangeRef, parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 29, source: "thread", defaultCity: "nyc" } as const;

describe("grouped exchange references", () => {
  test("spacing around the hyphen or grouped letters is the same reference", () => {
    expect(canonicalExchangeRef("EX-ABCDEFGHIJKL")).toBe("EX-ABCDEFGHIJKL");
    expect(canonicalExchangeRef("EX-ABCD EFGH IJKL")).toBe("EX-ABCDEFGHIJKL");
    expect(canonicalExchangeRef("ex - abcd efgh ijkl")).toBe("EX-ABCDEFGHIJKL");
    expect(parseExchangeCommand("pause EX-ABCD EFGH IJKL", ctx)).toEqual({
      kind: "command", command: { kind: "pause", ref: "EX-ABCDEFGHIJKL" },
    });
  });

  test("a short, long, or out-of-alphabet code is still not a reference", () => {
    expect(canonicalExchangeRef("EX-ABCD EFGH IJK")).toBeUndefined();
    expect(canonicalExchangeRef("EX-ABCD EFGH IJKL M")).toBeUndefined();
    expect(canonicalExchangeRef("EX-ABCD EFGH IJKQ")).toBeUndefined();
  });
});
