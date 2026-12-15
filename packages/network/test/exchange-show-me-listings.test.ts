import { describe, expect, test } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 29, source: "thread", defaultCity: "nyc" } as const;

describe("parseExchangeCommand list mine", () => {
  test('"show me my listings" lists the member\'s own listings like "show my listings"', () => {
    for (const text of ["show me my listings", "show me my exchange listings", "show me listings", "show my listings"]) {
      expect(parseExchangeCommand(text, ctx)).toEqual({ kind: "command", command: { kind: "list_mine" } });
    }
  });

  test("someone else's listings are still not a list-mine command", () => {
    expect(parseExchangeCommand("show me your listings", ctx).kind).toBe("none");
  });
});
