import { describe, expect, test } from "vitest";
import { DAY, EngineRng, fromLocal, type Presence } from "@thenetwork/core";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { screenCandidate } from "../src/filters.ts";
import { networkGrowth } from "../src/packs/network/generators.ts";
import { baseMember, emptyInput } from "../src/testkit.ts";
import { World } from "../src/world.ts";

const NOW = fromLocal(2026, 11, 16, 10, "America/New_York");

function growthCandidate(connPresence: Presence[]) {
  const input = emptyInput(NOW);
  input.members.push(
    baseMember("owner", { homeCity: "nyc" }),
    baseMember("conn", { homeCity: "nyc", joinedAt: NOW - 90 * DAY }),
  );
  input.intents.push({
    id: "i1", memberId: "owner", app: "ntwrk", category: "hobby",
    objective: "start a band", status: "active", createdAt: NOW - 10 * DAY, horizonDays: 60,
  });
  input.facets.push({
    id: "f1", memberId: "conn", kind: "skill", value: "band",
    tags: ["guitar", "drums", "bass", "vocals"], scope: "shareable", confidence: 1, provenance: "said",
  });
  input.presence.push({ memberId: "owner", city: "nyc", type: "home", areas: ["Williamsburg"] });
  input.presence.push(...connPresence);
  const w = new World(input, resolveConfig({ cities: ["nyc", "sf"] }), localEmbed);
  const out = networkGrowth({ w, memberExclusions: {}, rng: new EngineRng(1), unmatchedIntents: new Set(["i1"]) });
  const growth = out.find(c => c.participants.includes("conn"));
  expect(growth).toBeDefined();
  expect(growth!.participants).toEqual(["conn"]);
  return { w, growth: growth! };
}

describe("network_growth solo presence", () => {
  test("a connector present in the gap city passes the presence screen", () => {
    const { w, growth } = growthCandidate([
      { memberId: "conn", city: "nyc", type: "home", areas: ["Williamsburg"] },
    ]);
    expect(screenCandidate(w, growth)).toEqual({ phase: "Passed", alternates: [] });
    expect(growth.city).toBe("nyc");
    expect(growth.window).toBeDefined();
    expect(growth.window!.end).toBeGreaterThan(growth.window!.start);
  });

  test("a connector away from the gap city for the whole window is still refused", () => {
    const { w, growth } = growthCandidate([
      { memberId: "conn", city: "nyc", type: "home", areas: ["Williamsburg"] },
      { memberId: "conn", city: "sf", type: "temporary", areas: ["SoMa"], from: NOW - DAY, to: NOW + 30 * DAY },
    ]);
    expect(screenCandidate(w, growth)).toEqual({ phase: "Refused", refusal: "no_presence_overlap" });
  });
});
