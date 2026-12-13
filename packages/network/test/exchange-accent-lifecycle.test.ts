import { describe, expect, test } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 30, source: "thread", defaultCity: "nyc" } as never;

describe("parseExchangeCommand accented title", () => {
  test("pause café listing reads as a lifecycle command", () => {
    expect(parseExchangeCommand("pause café listing", ctx)).toEqual({ kind: "command", command: { kind: "pause", query: "café" } });
    expect(parseExchangeCommand("pause bike listing", ctx)).toEqual({ kind: "command", command: { kind: "pause", query: "bike" } });
  });
});
