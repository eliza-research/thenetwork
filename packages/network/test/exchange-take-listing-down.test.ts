import { describe, expect, test } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 29, source: "thread", defaultCity: "nyc" } as const;

describe("exchange take listing down", () => {
  test("the split take-down form closes like take down", () => {
    expect(parseExchangeCommand("take down my bike listing", ctx))
      .toEqual({ kind: "command", command: { kind: "close", query: "bike" } });
    expect(parseExchangeCommand("take my bike listing down", ctx))
      .toEqual({ kind: "command", command: { kind: "close", query: "bike" } });
    expect(parseExchangeCommand("take #2 down", ctx))
      .toEqual({ kind: "command", command: { kind: "close", index: 2 } });
    expect(parseExchangeCommand("take EX-ABCDEFGHIJKL down", ctx))
      .toEqual({ kind: "command", command: { kind: "close", ref: "EX-ABCDEFGHIJKL" } });
    expect(parseExchangeCommand("please take my bike listing down", ctx))
      .toEqual({ kind: "command", command: { kind: "close", query: "bike" } });
  });

  test("taking something somewhere else does not close a listing", () => {
    expect(parseExchangeCommand("take my bike down to the shop", ctx))
      .not.toMatchObject({ kind: "command", command: { kind: "close" } });
    expect(parseExchangeCommand("take it down", ctx))
      .not.toMatchObject({ kind: "command", command: { kind: "close" } });
  });
});
