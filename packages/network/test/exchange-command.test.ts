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
    ]) {
      expect(kind(question), question).toBe("none");
    }
  });
});
