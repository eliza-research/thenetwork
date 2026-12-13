import { describe, expect, test } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 30, source: "thread", defaultCity: "nyc" } as never;

describe("parseExchangeCommand question tail", () => {
  test("pause with a question mark reads like pause with a period", () => {
    expect(parseExchangeCommand("pause EX-ABCDEFGHIJKL?", ctx)).toEqual({ kind: "command", command: { kind: "pause", ref: "EX-ABCDEFGHIJKL" } });
    expect(parseExchangeCommand("pause 2?", ctx)).toEqual({ kind: "command", command: { kind: "pause", index: 2 } });
    expect(parseExchangeCommand("pause EX-ABCDEFGHIJKL.", ctx).kind).toBe("command");
  });
});
