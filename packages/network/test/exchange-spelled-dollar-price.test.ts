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

  it("reads 50 bucks like 50 dollars", () => {
    expect(draft("selling my couch for 50 bucks")?.priceCents).toBe(5000);
    expect(draft("iso a couch for 100 bucks")?.priceCents).toBe(10000);
    expect(draft("offer it for 20 bucks")?.priceCents).toBe(2000);
    expect(draft("selling bike for 20.999 bucks")?.priceCents).toBeNull();
  });

  it("keeps free listings at zero", () => {
    expect(draft("free couch")?.priceCents).toBe(0);
  });
});

it("handles prices across the verb and free-perk checks", () => {
  expect(draft("offer it for 20 dollars")?.priceCents).toBe(2000);
  expect(draft("list couch for 1,500.25 dollars, free shipping")?.priceCents).toBe(150025);
  expect(draft("list couch for 0 dollars")).toMatchObject({ mode: "free", priceCents: 0 });
});

it.each(["20.999", "1,50", "1,5000", "-20", "1.02.45"])("rejects malformed price %s as a whole", amount => {
  expect(draft("selling bike for " + amount + " dollars")?.priceCents).toBeNull();
});
