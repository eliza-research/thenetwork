import { describe, expect, it } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 30, source: "thread", defaultCity: "nyc" } as const;
const draft = (text: string) => {
  const parsed = parseExchangeCommand(text, ctx);
  return parsed.kind === "command" && parsed.command.kind === "create" ? parsed.command.draft : undefined;
};

describe("spelled-out dollar exchange price", () => {
  it("reads 50 dollars like $50", () => {
    expect(draft("selling my couch for 50 dollars")?.priceCents).toBe(5000);
    expect(draft("iso a couch for 100 dollars")?.priceCents).toBe(10000);
    expect(draft("selling my couch for $50")?.priceCents).toBe(5000);
  });

  it("keeps free listings at zero", () => {
    expect(draft("free couch")?.priceCents).toBe(0);
  });
});
