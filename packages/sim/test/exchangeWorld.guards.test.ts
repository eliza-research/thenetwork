import { describe, expect, it } from "vitest";
import type { ExchangeItem, MemberId } from "@thenetwork/core";
import { isItemsCompatible, runExchangeWorld } from "../src/apps/exchange/world.ts";

function makeItem(over: Partial<ExchangeItem> = {}): ExchangeItem {
  return {
    id: "ex-1",
    ref: "ref-1",
    appId: "ntwrk",
    memberId: "m-1" as MemberId,
    side: "offering",
    category: "items",
    subCategory: "items_general",
    mode: "paid_in_person",
    title: "Bike",
    summary: "Road bike",
    city: "nyc",
    neighborhood: "brooklyn",
    priceCents: 10_000,
    tags: ["bike"],
    status: "active",
    renewalCount: 0,
    createdAt: 1000,
    updatedAt: 1000,
    expiresAt: 2000,
    ...over,
  };
}

describe("exchange world compatibility and seed guards", () => {
  it("rejects paid-vs-free null price mismatch, swap-vs-paid mismatch, inactive items, and negative/NaN prices", () => {
    const paidNullOffer = makeItem({
      id: "o1",
      memberId: "m-1" as MemberId,
      side: "offering",
      mode: "paid_in_person",
      priceCents: null,
    });
    const freeSeek = makeItem({
      id: "s1",
      memberId: "m-2" as MemberId,
      side: "seeking",
      mode: "free",
      priceCents: 0,
    });
    expect(isItemsCompatible(paidNullOffer, freeSeek)).toBe(false);

    const swapOffer = makeItem({
      id: "o2",
      memberId: "m-1" as MemberId,
      side: "offering",
      mode: "swap",
      priceCents: 0,
    });
    const paidSeek = makeItem({
      id: "s2",
      memberId: "m-2" as MemberId,
      side: "seeking",
      mode: "paid_in_person",
      priceCents: 5_000,
    });
    expect(isItemsCompatible(swapOffer, paidSeek)).toBe(false);
    expect(
      isItemsCompatible(
        swapOffer,
        makeItem({ id: "s3", memberId: "m-2" as MemberId, side: "seeking", mode: "swap", priceCents: 0 }),
      ),
    ).toBe(true);

    expect(
      isItemsCompatible(
        makeItem({ id: "o3", memberId: "m-1" as MemberId, side: "offering", status: "closed" }),
        paidSeek,
      ),
    ).toBe(false);

    expect(
      isItemsCompatible(
        makeItem({ id: "o4", memberId: "m-1" as MemberId, side: "offering", priceCents: -500 }),
        paidSeek,
      ),
    ).toBe(false);
    expect(
      isItemsCompatible(
        makeItem({ id: "o5", memberId: "m-1" as MemberId, side: "offering", priceCents: Number.NaN }),
        paidSeek,
      ),
    ).toBe(false);

    const freeOffer = makeItem({
      id: "o6",
      memberId: "m-1" as MemberId,
      side: "offering",
      mode: "free",
      priceCents: 0,
    });
    expect(isItemsCompatible(freeOffer, freeSeek)).toBe(true);
    expect(isItemsCompatible(freeOffer, paidSeek)).toBe(true);
  });

  it("rejects non-integer or non-finite seeds in runExchangeWorld", async () => {
    await expect(runExchangeWorld(Number.NaN)).rejects.toThrow(RangeError);
    await expect(runExchangeWorld(Number.POSITIVE_INFINITY)).rejects.toThrow(RangeError);
    await expect(runExchangeWorld(1.5)).rejects.toThrow(RangeError);
  });
});
