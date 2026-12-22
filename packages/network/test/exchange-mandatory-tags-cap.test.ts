import { describe, expect, test } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

describe("parseExchangeCommand mandatory tags under the cap", () => {
  test("category and subcategory tags survive a listing full of extracted tags", () => {
    const result = parseExchangeCommand(
      "Sell my couch $200, speaks spanish french german italian portuguese japanese korean hindi arabic russian",
      { age: 30, source: "thread", defaultCity: "nyc" },
    );
    expect(result.kind).toBe("command");
    if (result.kind !== "command" || result.command.kind !== "create") throw new Error("expected create");
    expect(result.command.draft.tags).toContain("exchange:items");
    expect(result.command.draft.tags).toContain("exchange:items_general");
    expect(result.command.draft.tags.length).toBeLessThanOrEqual(10);
  });

  test("spare-seat tag survives a listing full of extracted tags", () => {
    const result = parseExchangeCommand(
      "Sell spare ticket $50 for hiking running yoga cooking photography chess tennis surfing painting music reading dancing fans",
      { age: 30, source: "thread", defaultCity: "nyc" },
    );
    expect(result.kind).toBe("command");
    if (result.kind !== "command" || result.command.kind !== "create") throw new Error("expected create");
    expect(result.command.draft.tags).toContain("exchange:items");
    expect(result.command.draft.tags).toContain("exchange:items_tickets");
    expect(result.command.draft.tags).toContain("event_type:spare_seat");
    expect(result.command.draft.tags.length).toBeLessThanOrEqual(10);
  });
});
