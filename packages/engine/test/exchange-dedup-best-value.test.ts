import { describe, expect, it } from "vitest";
import { DAY, type ExchangeItem, type Member, type MemberId } from "@thenetwork/core";
import { Rng } from "../../core/src/rng.ts";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { exchangeGenerator, exchangePackValue } from "../src/exchange.ts";
import type { GenCtx } from "../src/genkit.ts";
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

function makeItem(over: Partial<ExchangeItem> & Pick<ExchangeItem, "id" | "memberId" | "side">): ExchangeItem {
  return {
    ref: `EX-${over.id.replace(/[^a-z]/gi, "").toUpperCase().padEnd(12, "A").slice(0, 12)}`,
    appId: "ntwrk",
    category: "items",
    subCategory: "items_general",
    mode: "paid_in_person",
    title: "Item",
    summary: "An item.",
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

describe("exchangeGenerator dedup keeps the best-value item", () => {
  it("does not drop a higher-value offer when a lower-value offer from the same member sorts first", () => {
    const lowOffer = makeItem({
      id: "a-bike",
      memberId: "u1",
      side: "offering",
      title: "Road bike",
      summary: "A road bike.",
      tags: ["bike"],
    });
    const highOffer = makeItem({
      id: "z-bike",
      memberId: "u1",
      side: "offering",
      title: "Commuter road bike 54cm",
      summary: "Clean aluminum road bike.",
      tags: ["bike", "road", "54cm"],
    });
    const seek = makeItem({
      id: "bike-seek",
      memberId: "u2",
      side: "seeking",
      title: "Road bike wanted",
      summary: "Want a road bike.",
      priceCents: 40_000,
      tags: ["bike", "road", "54cm"],
    });
    const input: EngineInput = {
      now: NOW,
      members: [baseMember("u1"), baseMember("u2")],
      facets: [],
      intents: [],
      presence: [],
      edges: [],
      recentProposals: [],
      events: [],
      exchangeItems: [lowOffer, highOffer, seek],
    };
    const w = new World(input, resolveConfig({ cities: ["nyc"] }), localEmbed, networkPack);
    const pLow = w.match.profiles.find((p) => p.id === "ex:a-bike:offer")!;
    const pHigh = w.match.profiles.find((p) => p.id === "ex:z-bike:offer")!;
    const pSeek = w.match.profiles.find((p) => p.id === "ex:bike-seek:seek")!;
    expect(exchangePackValue(w, pHigh, pSeek)).toBeGreaterThan(exchangePackValue(w, pLow, pSeek));

    const ctx: GenCtx = { w, memberExclusions: {}, rng: new Rng("exchange-dedup"), unmatchedIntents: new Set() };
    const cands = exchangeGenerator(ctx);
    const anchors = cands.map((c) => c.anchor?.id);
    expect(anchors).toContain(highOffer.ref);
    expect(anchors).toContain(lowOffer.ref);
    expect(cands).toHaveLength(2);
  });
});
