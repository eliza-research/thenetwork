import { describe, expect, test } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 30, source: "thread", defaultCity: "nyc" } as const;

describe("parseExchangeCommand extend listing", () => {
  test("extend keeps a listing like renew, in the named, numbered, and reference forms", () => {
    expect(parseExchangeCommand("renew my bike listing", ctx)).toEqual({ kind: "command", command: { kind: "keep", query: "bike" } });
    expect(parseExchangeCommand("extend my bike listing", ctx)).toEqual({ kind: "command", command: { kind: "keep", query: "bike" } });
    expect(parseExchangeCommand("extend listing 2", ctx)).toEqual({ kind: "command", command: { kind: "keep", index: 2 } });
    expect(parseExchangeCommand("extend EX-AAAAAAAAAAAA", ctx)).toEqual({ kind: "command", command: { kind: "keep", ref: "EX-AAAAAAAAAAAA" } });
  });

  test("extending something that is not a listing is not a command", () => {
    expect(parseExchangeCommand("extend my deadline", ctx)).toEqual({ kind: "none" });
    expect(parseExchangeCommand("extend my bike listing tomorrow", ctx)).toEqual({ kind: "none" });
  });
});
