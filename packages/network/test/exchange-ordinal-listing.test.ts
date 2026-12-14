import { describe, expect, test } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 29, source: "thread", defaultCity: "nyc" } as const;

describe("exchange ordinal listing commands", () => {
  test("an ordinal reads like the number in my listings", () => {
    expect(parseExchangeCommand("pause 2", ctx)).toEqual({ kind: "command", command: { kind: "pause", index: 2 } });
    expect(parseExchangeCommand("pause the second listing", ctx)).toEqual({ kind: "command", command: { kind: "pause", index: 2 } });
    expect(parseExchangeCommand("close my third draft", ctx)).toEqual({ kind: "command", command: { kind: "close", index: 3 } });
    expect(parseExchangeCommand("publish the 1st listing", ctx)).toEqual({ kind: "command", command: { kind: "publish", index: 1 } });
  });

  test("a wrong suffix or a title query is not an ordinal index", () => {
    expect(parseExchangeCommand("pause the 2th listing", ctx).kind).toBe("none");
    expect(parseExchangeCommand("pause the chalk bag listing", ctx)).toEqual({ kind: "command", command: { kind: "pause", query: "chalk bag" } });
  });
});
