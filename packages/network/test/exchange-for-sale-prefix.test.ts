import { describe, expect, it } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 30, source: "thread", defaultCity: "nyc" } as const;
const draft = (text: string) => {
  const parsed = parseExchangeCommand(text, ctx);
  return parsed.kind === "command" && parsed.command.kind === "create" ? parsed.command.draft : undefined;
};

describe("exchange listing led by for sale", () => {
  it("reads a for-sale lead like a selling lead", () => {
    expect(draft("for sale: couch $50")).toMatchObject({ side: "offering", priceCents: 5000, title: "couch $50" });
    expect(draft("For sale - bike $300")).toMatchObject({ side: "offering", priceCents: 30000, title: "bike $300" });
    expect(draft("selling my couch $50")?.priceCents).toBe(5000);
  });

  it("keeps a question about a sale as no listing", () => {
    expect(draft("is my couch for sale?")).toBeUndefined();
  });
});
