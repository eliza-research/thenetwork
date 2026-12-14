import { describe, expect, test } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 29, source: "thread", defaultCity: "nyc" } as const;

describe("exchange lifecycle by a title with an accent or a dot", () => {
  test("an accented, dotted or plus title names the listing like the plain title", () => {
    expect(parseExchangeCommand("close my café table listing", ctx))
      .toEqual({ kind: "command", command: { kind: "close", query: "café table" } });
    expect(parseExchangeCommand("pause my 3.5mm cable listing", ctx))
      .toEqual({ kind: "command", command: { kind: "pause", query: "3.5mm cable" } });
    expect(parseExchangeCommand("close my C++ book listing", ctx))
      .toEqual({ kind: "command", command: { kind: "close", query: "C++ book" } });
    expect(parseExchangeCommand("close my cafe table listing", ctx))
      .toEqual({ kind: "command", command: { kind: "close", query: "cafe table" } });
  });

  test("a sentence without the listing word is still not a lifecycle command", () => {
    expect(parseExchangeCommand("close my café table", ctx)).toEqual({ kind: "none" });
  });
});
