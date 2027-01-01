import { describe, expect, it } from "vitest";
import { DAY, type ExchangeItem, type Member, type MemberId } from "@thenetwork/core";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { exchangePackValue, exchangePairReason } from "../src/exchange.ts";
import { networkPack } from "../src/packs/network/index.ts";
import type { EngineInput } from "../src/types.ts";
import { World } from "../src/world.ts";

const NOW = Date.UTC(2026, 10, 18, 16, 0, 0);

function baseMember(id: MemberId): Member {
  return {
    id,
    name: id,
    age: 29,
    joinedAt: NOW - 14 * DAY,
    state: "normal",
    homeCity: "nyc",
    unansweredProactive: 0,
    apps: ["ntwrk"],
    prefs: {
      categoriesOptIn: ["help", "social", "professional", "romance"],
      romanceOptIn: true,
      formats: ["one_to_one", "small_group"],
      quietHours: [22, 8],
      maxTravelMinutes: 45,
      onlyWhenAsked: false,
    },
  };
}

function makeExchangeItem(over: Partial<ExchangeItem> & Pick<ExchangeItem, "id" | "memberId" | "side">): ExchangeItem {
  return {
    ref: `EX-${over.id.replace(/[^a-z]/gi, "").toUpperCase().padEnd(12, "A").slice(0, 12)}`,
    appId: "ntwrk",
    category: "items",
    subCategory: "items_general",
    mode: "paid_in_person",
    title: "Commuter road bike 54cm",
    summary: "Clean aluminum road bike.",
    city: "nyc",
    neighborhood: "brooklyn",
    priceCents: 35_000,
    tags: ["bike"],
    status: "active",
    renewalCount: 0,
    createdAt: NOW - DAY,
    updatedAt: NOW - DAY,
    expiresAt: NOW + 14 * DAY,
    ...over,
  };
}

function packValue(offerTags: string[]): number {
  const offer = makeExchangeItem({ id: "bike-offer", memberId: "u1", side: "offering", tags: offerTags });
  const seek = makeExchangeItem({ id: "bike-seek", memberId: "u2", side: "seeking", priceCents: 40_000, tags: ["bike"] });
  const input: EngineInput = {
    now: NOW,
    members: [baseMember("u1"), baseMember("u2")],
    facets: [],
    intents: [],
    presence: [],
    edges: [],
    recentProposals: [],
    events: [],
    exchangeItems: [offer, seek],
  };
  const w = new World(input, resolveConfig({ cities: ["nyc"] }), localEmbed, networkPack);
  const pOffer = w.match.profiles.find(p => p.id === "ex:bike-offer:offer")!;
  const pSeek = w.match.profiles.find(p => p.id === "ex:bike-seek:seek")!;
  expect(exchangePairReason(w, pOffer, pSeek)).toBeNull();
  return exchangePackValue(w, pOffer, pSeek);
}

describe("exchange tag overlap", () => {
  it("duplicate tags on one item do not inflate the tag-overlap score", () => {
    const single = packValue(["bike"]);
    // Case/whitespace variants clean to the same token; repeats must count once.
    expect(packValue(["bike", "Bike", " bike "])).toBe(single);
    expect(packValue(["bike", "bike", "bike"])).toBe(single);
  });
});
