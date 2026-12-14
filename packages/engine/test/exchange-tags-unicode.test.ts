import { describe, expect, it } from "vitest";
import { DAY, type ExchangeItem, type Member, type MemberId } from "@thenetwork/core";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { exchangeTags } from "../src/exchange.ts";
import { networkPack } from "../src/packs/network/index.ts";
import type { EngineInput } from "../src/types.ts";
import { World } from "../src/world.ts";

const NOW = Date.UTC(2026, 11, 14, 12, 0);
const member = (id: MemberId): Member => ({
  id, name: id, age: 29, joinedAt: NOW - 14 * DAY, state: "normal", homeCity: "nyc",
  unansweredProactive: 0, apps: ["ntwrk"],
  prefs: { categoriesOptIn: ["help", "social"], romanceOptIn: false, formats: ["one_to_one"], quietHours: [22, 8], maxTravelMinutes: 45, onlyWhenAsked: false },
});
const item = (id: string, memberId: MemberId, tags: string[]): ExchangeItem => ({
  id, ref: `EX-${id.replace(/[^a-z]/gi, "").toUpperCase().padEnd(12, "A").slice(0, 12)}`,
  appId: "ntwrk", memberId, side: "offering",
  category: "items", subCategory: "items_general", mode: "paid_in_person",
  title: "Listing", summary: "Clean.", city: "nyc",
  priceCents: 10_000, tags, status: "active",
  renewalCount: 0, createdAt: NOW - DAY, updatedAt: NOW - DAY, expiresAt: NOW + 14 * DAY,
});

describe("exchangeTags unicode tokens", () => {
  it("non-Latin tags stay distinct instead of collapsing to one '_' token", () => {
    const input: EngineInput = {
      now: NOW, members: [member("u1"), member("u2")], facets: [], intents: [], presence: [], edges: [],
      recentProposals: [], events: [],
      exchangeItems: [item("jp-bike", "u1", ["自転車", "café"]), item("jp-fridge", "u2", ["冷蔵庫", "cafe"])],
    };
    const w = new World(input, resolveConfig({ cities: ["nyc"] }), localEmbed, networkPack);
    const tagsOf = (entityId: string) =>
      exchangeTags(w, w.match.profiles.find(p => p.id === entityId)! as never).offers;
    const bike = tagsOf("ex:jp-bike:offer");
    const fridge = tagsOf("ex:jp-fridge:offer");
    expect(bike).toContain("自転車");
    expect(fridge).toContain("冷蔵庫");
    expect(bike).not.toContain("_");
    expect(fridge).not.toContain("_");
    // Diacritics fold, so the same word with/without an accent is one token.
    expect(bike).toContain("cafe");
    expect(fridge).toContain("cafe");
  });
});
