import { describe, expect, it } from "vitest";
import { DAY, type ExchangeItem, type Member, type MemberId } from "@thenetwork/core";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { exchangeTags } from "../src/exchange.ts";
import { networkPack } from "../src/packs/network/index.ts";
import type { EngineInput } from "../src/types.ts";
import { World } from "../src/world.ts";
const NOW = Date.UTC(2026, 11, 13, 12, 0);
const member = (id: MemberId): Member => ({
  id, name: id, age: 29, joinedAt: NOW - 14 * DAY, state: "normal", homeCity: "nyc",
  unansweredProactive: 0, apps: ["ntwrk"],
  prefs: { categoriesOptIn: ["help", "social"], romanceOptIn: false, formats: ["one_to_one"], quietHours: [22, 8], maxTravelMinutes: 45, onlyWhenAsked: false },
});
describe("exchangeTags deduplication", () => {
  it("duplicate, case-variant and category tags appear once", () => {
    const offer: ExchangeItem = {
      id: "bike-offer", ref: "EX-BIKEOFFERAA", appId: "ntwrk", memberId: "u1", side: "offering",
      category: "items", subCategory: "items_general", mode: "paid_in_person",
      title: "Commuter road bike", summary: "Clean bike.", city: "nyc", neighborhood: "brooklyn",
      priceCents: 35_000, tags: ["Bike", " bike ", "ex_cat:items"], status: "active",
      renewalCount: 0, createdAt: NOW - DAY, updatedAt: NOW - DAY, expiresAt: NOW + 14 * DAY,
    };
    const input: EngineInput = {
      now: NOW, members: [member("u1")], facets: [], intents: [], presence: [], edges: [],
      recentProposals: [], events: [], exchangeItems: [offer],
    };
    const w = new World(input, resolveConfig({ cities: ["nyc"] }), localEmbed, networkPack);
    const profile = w.match.profiles.find(p => p.id === "ex:bike-offer:offer")!;
    const tags = exchangeTags(w, profile as never);
    for (const list of [tags.offers, tags.interests]) {
      expect(list.filter(t => t === "bike")).toHaveLength(1);
      expect(list.filter(t => t === "ex_cat:items")).toHaveLength(1);
      expect(new Set(list).size).toBe(list.length);
    }
  });
});
