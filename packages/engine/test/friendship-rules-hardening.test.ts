import { describe, expect, it } from "vitest";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { friendshipPack } from "../src/packs/friendship/index.ts";
import { friendshipInfo } from "../src/packs/friendship/info.ts";
import {
  FRIENDSHIP_CANDIDATE_POST_RULES,
  FRIENDSHIP_CANDIDATE_PRE_RULES,
  friendshipMemberRules,
  friendshipPairRules,
  friendshipRosterVerified,
  friendshipZoneDensity,
} from "../src/packs/friendship/rules.ts";
import { baseMember, emptyInput, facet } from "../src/testkit.ts";
import { World } from "../src/world.ts";

const NOW = Date.UTC(2026, 11, 12, 12);

describe("friendship/rules hardening", () => {
  it("rejects empty or sparse rosters in friendshipRosterVerified instead of vacuously returning true", () => {
    const input = emptyInput(NOW);
    input.members.push(baseMember("a", { homeCity: "nyc" }));
    const w = new World(input, resolveConfig({ cities: ["nyc"] }), localEmbed, friendshipPack);

    expect(friendshipRosterVerified(w, [])).toBe(false);
    const sparse = new Array<string>(2);
    sparse[0] = "a";
    expect(friendshipRosterVerified(w, sparse)).toBe(false);
  });

  it("uses the same default nyc city fallback in friendshipZoneDensity as zoneDensityOf", () => {
    const input = emptyInput(NOW);
    const m = baseMember("a", { age: 25, homeCity: "nyc" });
    input.members.push(m);
    input.presence.push({ memberId: "a", city: "nyc", type: "home", areas: ["williamsburg"] });
    input.facets.push(
      facet("a", 1, "preference", "verified", ["verify:age:pass", "verify:liveness:pass"]),
    );
    const w = new World(input, resolveConfig({ cities: ["nyc"] }), localEmbed, friendshipPack);
    // Simulate a member entry with city omitted before zone density is indexed
    const fi = friendshipInfo(w).get("a")!;
    fi.city = undefined;
    (w.get("a")!.m as unknown as { homeCity?: string }).homeCity = undefined;

    expect(friendshipZoneDensity(w, "a")).toBeGreaterThanOrEqual(1);
  });

  it("freezes exported and cached friendship rule lists", () => {
    expect(Object.isFrozen(friendshipMemberRules())).toBe(true);
    expect(Object.isFrozen(friendshipPairRules())).toBe(true);
    expect(Object.isFrozen(FRIENDSHIP_CANDIDATE_PRE_RULES)).toBe(true);
    expect(Object.isFrozen(FRIENDSHIP_CANDIDATE_POST_RULES)).toBe(true);
  });
});
