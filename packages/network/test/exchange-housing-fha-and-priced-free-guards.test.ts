import { describe, expect, test } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 29, source: "thread", defaultCity: "nyc" } as const;

describe("parseExchangeCommand housing FHA, anti-scam floor, and priced free-perk guards", () => {
  test("classifies housing listings as housing even when a ticket or spare seat is mentioned, enforcing FHA and anti-scam floor", () => {
    const fhaBypass = parseExchangeCommand(
      "Offering 2br apartment for rent $2200/mo in Brooklyn, Christians only, no kids, includes spare concert ticket",
      ctx,
    );
    expect(fhaBypass).toMatchObject({ kind: "refused", reason: "fha_violation" });

    const bareAptFha = parseExchangeCommand(
      "Offering apartment in Brooklyn $2200/mo, no Section 8, bonus concert ticket",
      ctx,
    );
    expect(bareAptFha).toMatchObject({ kind: "refused", reason: "fha_violation" });

    const scamBypass = parseExchangeCommand(
      "Sublet 1br apartment $100/mo in Manhattan, free concert tickets included",
      ctx,
    );
    expect(scamBypass).toMatchObject({ kind: "refused", reason: "price_outlier_scam" });

    // Legitimate ticket listing mentioning pickup near an apartment / 1br / studio apt still classifies as items_tickets.
    const legTicket = parseExchangeCommand(
      "Selling a spare concert ticket $45, pickup near my apartment in Brooklyn",
      ctx,
    );
    expect(legTicket).toMatchObject({
      kind: "command",
      command: { kind: "create", draft: { category: "items", subCategory: "items_tickets", priceCents: 4500 } },
    });

    const legTicket1br = parseExchangeCommand(
      "Selling a spare concert ticket $45, pickup at my 1br apartment in Brooklyn",
      ctx,
    );
    expect(legTicket1br).toMatchObject({
      kind: "command",
      command: { kind: "create", draft: { category: "items", subCategory: "items_tickets", priceCents: 4500 } },
    });

    const legTicketStudio = parseExchangeCommand(
      "Selling 2 concert tickets $90, pickup near my studio apt in Brooklyn",
      ctx,
    );
    expect(legTicketStudio).toMatchObject({
      kind: "command",
      command: { kind: "create", draft: { category: "items", subCategory: "items_tickets", priceCents: 9000 } },
    });

    // Explicit rental / lease-takeover language still enforces housing FHA even after a ticket lead.
    const disguisedRental = parseExchangeCommand(
      "Selling a spare concert ticket, apartment for rent $2200/mo in Brooklyn, no kids",
      ctx,
    );
    expect(disguisedRental).toMatchObject({ kind: "refused", reason: "fha_violation" });
  });

  test("preserves paid mode and anti-scam floor on priced listings mentioning unenumerated free perks", () => {
    const paidApt = parseExchangeCommand(
      "List 1br apartment $2400/mo in Brooklyn, free utilities and laundry",
      ctx,
    );
    expect(paidApt).toMatchObject({
      kind: "command",
      command: {
        kind: "create",
        draft: { category: "housing", mode: "paid_in_person", priceCents: 240_000 },
      },
    });

    const scamApt = parseExchangeCommand(
      "Sublet 1br apartment $100/mo in Manhattan, free laundry",
      ctx,
    );
    expect(scamApt).toMatchObject({ kind: "refused", reason: "price_outlier_scam" });

    const paidArticlePerk = parseExchangeCommand(
      "Offering a 1br apartment $2400/mo in Brooklyn, free laundry",
      ctx,
    );
    expect(paidArticlePerk).toMatchObject({
      kind: "command",
      command: {
        kind: "create",
        draft: { category: "housing", mode: "paid_in_person", priceCents: 240_000 },
      },
    });
  });

  test("refuses explicit free or swap listings that also carry a positive price instead of zeroing the price", () => {
    expect(parseExchangeCommand("Free couch $200 in Brooklyn", ctx)).toMatchObject({
      kind: "refused",
      reason: "price_invalid",
    });
    expect(parseExchangeCommand("Post a free couch $200 in Brooklyn", ctx)).toMatchObject({
      kind: "refused",
      reason: "price_invalid",
    });
    expect(parseExchangeCommand("Offering a free couch $200 in Brooklyn", ctx)).toMatchObject({
      kind: "refused",
      reason: "price_invalid",
    });
    expect(parseExchangeCommand("List a free bike $50 in Brooklyn", ctx)).toMatchObject({
      kind: "refused",
      reason: "price_invalid",
    });
    expect(parseExchangeCommand("Giving away sofa $150 in Brooklyn", ctx)).toMatchObject({
      kind: "refused",
      reason: "price_invalid",
    });
    expect(parseExchangeCommand("Free 2br apartment in Manhattan $100", ctx)).toMatchObject({
      kind: "refused",
      reason: "price_invalid",
    });
    expect(parseExchangeCommand("Swap my 1br apartment in Brooklyn $500", ctx)).toMatchObject({
      kind: "refused",
      reason: "price_invalid",
    });
    expect(parseExchangeCommand("Swap my studio apartment in Brooklyn", ctx)).toMatchObject({
      kind: "command",
      command: { kind: "create", draft: { category: "housing", mode: "swap", priceCents: 0 } },
    });
  });

  test("does not let ticket-lead prefix bypass housing/FHA classification when housing offer signals are present", () => {
    expect(parseExchangeCommand("Selling a spare concert ticket $45, 1br apartment in Brooklyn $2200/mo, no kids", ctx)).toMatchObject({
      kind: "refused",
      reason: "fha_violation",
    });
    expect(parseExchangeCommand("Selling a spare concert ticket $45, 1br apartment in Brooklyn $2200/mo", ctx)).toMatchObject({
      kind: "refused",
      reason: "price_outlier_scam",
    });
    expect(parseExchangeCommand("Selling a spare concert ticket, 1br apartment in Brooklyn $2200/mo", ctx)).toMatchObject({
      kind: "command",
      command: { kind: "create", draft: { category: "housing", subCategory: "housing_apt" } },
    });
    expect(parseExchangeCommand("Selling a spare concert ticket $45, 1br apartment in Brooklyn, no kids", ctx)).toMatchObject({
      kind: "refused",
      reason: "fha_violation",
    });
    expect(parseExchangeCommand("Selling 2 concert tickets $45, pickup near my 1br apartment in Brooklyn", ctx)).toMatchObject({
      kind: "command",
      command: { kind: "create", draft: { category: "items", subCategory: "items_tickets" } },
    });
  });
});
