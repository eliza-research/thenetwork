import { describe, expect, it } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 30, source: "thread", defaultCity: "nyc" } as const;
const draft = (text: string) => {
  const parsed = parseExchangeCommand(text, ctx);
  return parsed.kind === "command" && parsed.command.kind === "create" ? parsed.command.draft : undefined;
};

describe("exchange price stated in USD", () => {
  it("reads USD before or after the amount like the dollar form", () => {
    expect(draft("selling my couch for 50 USD")?.priceCents).toBe(5000);
    expect(draft("iso a couch for USD 100")?.priceCents).toBe(10000);
    expect(draft("offer it for 20 USD")?.priceCents).toBe(2000);
    expect(draft("selling bike for 2k USD")?.priceCents).toBe(200000);
    expect(draft("selling my couch for 50 dollars")?.priceCents).toBe(5000);
    expect(draft("list couch for 0 USD")).toMatchObject({ mode: "free", priceCents: 0 });
  });

  it("keeps malformed and other-currency amounts unread", () => {
    expect(draft("selling bike for 20.999 USD")?.priceCents).toBeNull();
    expect(draft("selling bike for 50 EUR")?.priceCents).toBeNull();
  });
});
