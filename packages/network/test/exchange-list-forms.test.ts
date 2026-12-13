import { describe, expect, test } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 30, source: "thread", defaultCity: "nyc" } as never;

describe("parseExchangeCommand list forms", () => {
  test("show me my listings lists mine", () => {
    expect(parseExchangeCommand("show me my listings", ctx)).toEqual({ kind: "command", command: { kind: "list_mine" } });
    expect(parseExchangeCommand("my listings", ctx)).toEqual({ kind: "command", command: { kind: "list_mine" } });
  });
});
