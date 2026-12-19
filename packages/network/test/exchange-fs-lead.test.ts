import { describe, expect, test } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 29, source: "thread", defaultCity: "nyc" } as const;

describe("FS exchange commands", () => {
  test("reads an FS lead as an offering listing, like selling", () => {
    expect(parseExchangeCommand("FS: couch $50", ctx)).toMatchObject({
      kind: "command",
      command: {
        kind: "create",
        draft: { side: "offering", mode: "paid_in_person", priceCents: 5000, title: "couch $50" },
      },
    });
  });

  test("keeps the selling form and non-listings unchanged", () => {
    expect(parseExchangeCommand("selling my couch for $50", ctx)).toMatchObject({
      kind: "command",
      command: { kind: "create", draft: { side: "offering", mode: "paid_in_person", priceCents: 5000 } },
    });
    expect(parseExchangeCommand("FS it", ctx).kind).toBe("none");
    expect(parseExchangeCommand("what does FS mean?", ctx).kind).toBe("none");
  });
});
