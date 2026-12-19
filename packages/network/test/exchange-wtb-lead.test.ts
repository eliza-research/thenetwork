import { describe, expect, test } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 29, source: "thread", defaultCity: "nyc" } as const;

describe("WTB exchange commands", () => {
  test("reads a WTB lead as a seeking listing, like wanted", () => {
    expect(parseExchangeCommand("WTB: couch $50", ctx)).toMatchObject({
      kind: "command",
      command: {
        kind: "create",
        draft: { side: "seeking", mode: "iso", priceCents: 5000, title: "couch $50" },
      },
    });
    expect(parseExchangeCommand("want to buy a bike $300", ctx)).toMatchObject({
      kind: "command",
      command: {
        kind: "create",
        draft: { side: "seeking", mode: "iso", priceCents: 30000, title: "a bike $300" },
      },
    });
  });

  test("keeps the wanted form and non-listings unchanged", () => {
    expect(parseExchangeCommand("wanted: couch $50", ctx)).toMatchObject({
      kind: "command",
      command: { kind: "create", draft: { side: "seeking", mode: "iso", priceCents: 5000 } },
    });
    expect(parseExchangeCommand("do you want to buy my couch?", ctx).kind).toBe("none");
    expect(parseExchangeCommand("WTB it", ctx).kind).toBe("none");
  });
});
