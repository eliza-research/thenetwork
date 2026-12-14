import { describe, expect, test } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 29, source: "thread", defaultCity: "nyc" } as const;

describe("borrow exchange commands", () => {
  test("reads a borrow request as seeking, not offering", () => {
    for (const text of [
      "borrow a ladder this weekend",
      "borrowing a drill tomorrow",
      "borrow a ladder for $10",
    ]) {
      expect(parseExchangeCommand(text, ctx)).toMatchObject({
        kind: "command",
        command: {
          kind: "create",
          draft: { side: "seeking", mode: "iso", category: "rentals", subCategory: "rentals_gear" },
        },
      });
    }
    expect(parseExchangeCommand("borrow a ladder for $10", ctx)).toMatchObject({
      kind: "command",
      command: { kind: "create", draft: { priceCents: 1000 } },
    });
  });

  test("keeps the same intent seeking however it is phrased", () => {
    for (const text of ["wanted: ladder to borrow", "ISO ladder to borrow"]) {
      expect(parseExchangeCommand(text, ctx)).toMatchObject({
        kind: "command",
        command: { kind: "create", draft: { side: "seeking", mode: "iso" } },
      });
    }
    expect(parseExchangeCommand("borrow it please", ctx).kind).toBe("none");
  });
});
