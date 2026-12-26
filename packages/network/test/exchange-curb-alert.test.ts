import { describe, expect, test } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 30, source: "thread", defaultCity: "nyc" } as const;

describe("curb alert exchange listing", () => {
  test("reads a curb alert lead as a free listing like a free lead", () => {
    for (const text of ["curb alert: bike", "curb alert: free bike"]) {
      expect(parseExchangeCommand(text, ctx)).toMatchObject({
        kind: "command",
        command: {
          kind: "create",
          draft: { side: "offering", mode: "free", priceCents: 0, subCategory: "items_free" },
        },
      });
    }
  });

  test("a curb alert mention that is not a listing lead stays unread", () => {
    expect(parseExchangeCommand("I saw a curb alert yesterday", ctx)).toEqual({ kind: "none" });
  });
});
