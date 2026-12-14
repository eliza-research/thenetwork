import { describe, expect, test } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 30, source: "thread", defaultCity: "nyc" } as const;

describe("parseExchangeCommand view my listings", () => {
  test("view and see list my listings like show and list", () => {
    expect(parseExchangeCommand("show my listings", ctx)).toEqual({ kind: "command", command: { kind: "list_mine" } });
    expect(parseExchangeCommand("view my listings", ctx)).toEqual({ kind: "command", command: { kind: "list_mine" } });
    expect(parseExchangeCommand("see my exchange listings", ctx)).toEqual({ kind: "command", command: { kind: "list_mine" } });
  });

  test("another member's listings or deleting mine is not a list", () => {
    expect(parseExchangeCommand("view your listings", ctx)).toEqual({ kind: "none" });
    expect(parseExchangeCommand("delete my listings", ctx)).toEqual({ kind: "none" });
  });
});
