import { expect, test } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 29, source: "thread", defaultCity: "nyc" } as const;

test("a WTS exchange lead starts an offering draft like a selling lead", () => {
  expect(parseExchangeCommand("WTS: couch $50", ctx)).toMatchObject({
    kind: "command",
    command: { kind: "create", draft: { side: "offering", mode: "paid_in_person", priceCents: 5000, title: "couch $50" } },
  });
  expect(parseExchangeCommand("selling my couch for $50", ctx)).toMatchObject({
    kind: "command",
    command: { kind: "create", draft: { side: "offering", priceCents: 5000 } },
  });
  expect(parseExchangeCommand("WTS it", ctx).kind).toBe("none");
  expect(parseExchangeCommand("what does WTS mean?", ctx).kind).toBe("none");
});
