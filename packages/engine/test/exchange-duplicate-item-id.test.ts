import { describe, expect, test } from "vitest";
import type { ExchangeItem } from "@thenetwork/core";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { exchangeEntityId, exchangeItemForEntity, exchangeMemberships } from "../src/exchange.ts";
import { networkPack } from "../src/packs/network/index.ts";
import { baseMember, emptyInput } from "../src/testkit.ts";
import { World } from "../src/world.ts";

const item = (over: Partial<ExchangeItem>): ExchangeItem => ({
  id: "ex1", ref: "ex1", appId: "ntwrk", memberId: "m1" as ExchangeItem["memberId"],
  side: "offering", category: "items", subCategory: "items_general", mode: "paid_in_person",
  title: "Bike", summary: "Bike", city: "sf", priceCents: 10000, tags: [],
  status: "active", renewalCount: 0, expiresAt: 9999999999999, createdAt: 0, updatedAt: 0,
  ...over,
} as ExchangeItem);

describe("exchange index identity", () => {
  test("the second listing with an existing id is ignored, and NaN expiry never lists", () => {
    const input = emptyInput();
    input.members.push(baseMember("m1"), baseMember("m2"));
    input.exchangeItems = [
      item({}),
      item({ memberId: "m2" as ExchangeItem["memberId"], title: "Other bike" }),
      item({ id: "ex2", ref: "ex2", expiresAt: NaN }),
    ];
    const w = new World(input, resolveConfig({ seed: 1 }), localEmbed, networkPack);
    expect(exchangeItemForEntity(w, exchangeEntityId("ex1", "offer"))?.memberId).toBe("m1");
    expect(exchangeMemberships(w, "m2" as never)).toEqual([]);
    expect(exchangeMemberships(w, "m1" as never).map(m => m.id)).toEqual([exchangeEntityId("ex1", "offer")]);
  });
});
