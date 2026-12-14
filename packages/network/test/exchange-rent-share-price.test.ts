import { describe, expect, test } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 29, source: "thread", defaultCity: "nyc" } as const;

function priceCents(text: string): number | null | undefined {
  const parsed = parseExchangeCommand(text, ctx);
  if (parsed.kind !== "command" || parsed.command.kind !== "create") return undefined;
  return parsed.command.draft.priceCents;
}

describe("rent-split exchange prices", () => {
  test("uses the explicit per-person share, not the total rent stated first", () => {
    expect(priceCents(
      "looking for a roommate for my spare bedroom, rent is $2,800 total, your share is $1,400/month",
    )).toBe(140_000);
    expect(priceCents(
      "looking for a roommate to share my apartment, $3,000 total rent split three ways, $1,000 each",
    )).toBe(100_000);
    expect(priceCents(
      "looking for a roommate to share my apartment, $2,800 total, per person: $1,400",
    )).toBe(140_000);
  });

  test("keeps a share stated first and single-price listings unchanged", () => {
    expect(priceCents(
      "looking for a roommate for shared room in my apartment, $1,400/month each, $2,800 total",
    )).toBe(140_000);
    expect(priceCents(
      "looking for a roommate for shared room in my apartment $900",
    )).toBe(90_000);
    expect(priceCents(
      "looking for a roommate for shared room in my apartment $1,400/month, $700 deposit",
    )).toBe(140_000);
  });
});
