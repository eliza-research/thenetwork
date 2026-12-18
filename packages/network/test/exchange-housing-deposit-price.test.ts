import { describe, expect, test } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 29, source: "thread", defaultCity: "nyc" } as const;

function priceCents(text: string): number | null | undefined {
  const parsed = parseExchangeCommand(text, ctx);
  if (parsed.kind !== "command" || parsed.command.kind !== "create") return undefined;
  return parsed.command.draft.priceCents;
}

describe("exchange housing deposit vs monthly price", () => {
  test("does not let a deposit amount pass the housing anti-scam floor", () => {
    expect(
      parseExchangeCommand("list 1br apartment in Brooklyn, $1200 deposit, $200/mo", ctx),
    ).toMatchObject({ kind: "refused", reason: "price_outlier_scam" });
  });

  test("does not refuse a legitimate listing whose deposit is below the floor", () => {
    expect(priceCents("list 1br apartment in Brooklyn, $500 deposit, $1200/mo")).toBe(120_000);
    expect(priceCents("list 1br apartment in Brooklyn, deposit: $500, rent is $1200")).toBe(120_000);
    expect(
      priceCents("list 1br apartment in Brooklyn, security deposit of $500, $1200 per month"),
    ).toBe(120_000);
  });

  test("stores the monthly rent, not the security deposit, for roommate listings", () => {
    expect(
      priceCents("list roommate for spare bedroom in my apartment, $900 security deposit, rent $1100/month"),
    ).toBe(110_000);
    expect(priceCents("list 1br apartment in Brooklyn $1200/mo, $500 deposit")).toBe(120_000);
  });

  test("a deposit alone is not a monthly price", () => {
    expect(
      parseExchangeCommand("list 1br apartment in Brooklyn, $1200 deposit only", ctx),
    ).toMatchObject({ kind: "refused", reason: "price_outlier_scam" });
  });

  test("ordinary single-price listings are unchanged", () => {
    expect(priceCents("selling bike $300, originally $500")).toBe(30_000);
    expect(priceCents("list smoke-free 1br apartment $2400/mo in Brooklyn")).toBe(240_000);
  });
});
