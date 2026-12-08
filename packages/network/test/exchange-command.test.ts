import { describe, expect, test } from "vitest";
import type { City } from "@thenetwork/core";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 30, source: "thread", defaultCity: "nyc" as City };
const kind = (text: string) => parseExchangeCommand(text, ctx).kind;

describe("exchange create command", () => {
  test("a direct create text is a command", () => {
    for (const direct of [
      "Sell my bike",
      "Sell my bike for $50",
      "List my bike for sale",
      "Post a bike for sale",
      "Offer my old couch",
      "Wanted: a bike",
      "ISO a bike",
      "Swap my bike for a camera",
      "Giving away my couch",
      "Rent out my spare room",
      "Borrow a ladder",
      "Free couch",
      "free bookshelf, pickup in Astoria",
      "Free Saturday afternoon, anyone up for tennis?",
      "Post my bike for sale for $50. Anyone interested?",
      "Selling my bike for $50, anyone interested?",
      "Post my bike for sale! Anyone interested?",
      "Sell my bike; anyone interested?",
    ]) {
      expect(kind(direct), direct).toBe("command");
    }
    const created = parseExchangeCommand("Sell my bike", ctx);
    expect(created.kind).toBe("command");
    if (created.kind === "command" && created.command.kind === "create") {
      expect(created.command.draft.title).toBe("Sell my bike");
    }
  });

  test("a question form is not a create command", () => {
    for (const question of [
      "Sell my bike?",
      "List my bike for sale?",
      "Post a bike for sale?",
      "Offer my old couch?",
      "Wanted: a bike?",
      "ISO a bike?",
      "Swap my bike for a camera?",
      "Giving away my couch?",
      "Rent out my spare room?",
      "Borrow a ladder?",
      "Can I sell my bike?",
      "How do I sell my bike?",
      "Sell my bike??",
      "SELL MY BIKE？",
    ]) {
      expect(kind(question), question).toBe("none");
    }
  });

  test("reviewer cases: offer followed by a buyer question stays a create", () => {
    const commandKind = (text: string) => {
      const result = parseExchangeCommand(text, ctx);
      return result.kind === "command" ? result.command.kind : result.kind;
    };
    for (const [text, expected] of [
      ["Post my bike for sale for $50. Anyone interested?", "create"],
      ["Selling my bike for $50, anyone interested?", "create"],
      ["Sell my bike??", "none"],
      ["SELL MY BIKE？", "none"],
      ["Free couch", "create"],
      ["List my listings?", "list_mine"],
    ] as const) {
      expect(commandKind(text), text).toBe(expected);
    }
  });
});
