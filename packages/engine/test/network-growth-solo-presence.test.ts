import { describe, expect, test } from "vitest";
import { DAY, EngineRng, HOUR, fromLocal, type Presence } from "@thenetwork/core";
import { resolveConfig } from "../src/config.ts";
import { runEngine } from "../src/engine.ts";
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

  test("a one-participant candidate of another kind still needs a pair overlap", () => {
    const { w, growth } = growthCandidate([
      { memberId: "conn", city: "nyc", type: "home", areas: ["Williamsburg"] },
    ]);
    const solo = { ...growth, kind: "intro" as const };
    expect(screenCandidate(w, solo)).toEqual({ phase: "Refused", refusal: "no_presence_overlap" });
  });

  test("a growth candidate without a gap city does not pass presence at home", () => {
    const { w, growth } = growthCandidate([
      { memberId: "conn", city: "nyc", type: "home", areas: ["Williamsburg"] },
    ]);
    const noGapCity = { ...growth, preferredCity: undefined };
    expect(screenCandidate(w, noGapCity)).toEqual({ phase: "Refused", refusal: "no_presence_overlap" });
  });

  test("minOverlapHours is a floor for solo presence, not scaled down by a short fixed window", () => {
    const presence: Presence[] = [
      { memberId: "conn", city: "nyc", type: "home", areas: ["Williamsburg"] },
    ];
    const short = growthCandidate(presence);
    const oneHour = { ...short.growth, fixedWindow: { start: NOW, end: NOW + HOUR } };
    expect(screenCandidate(short.w, oneHour)).toEqual({ phase: "Refused", refusal: "no_presence_overlap" });

    const long = growthCandidate(presence);
    const fourHours = { ...long.growth, fixedWindow: { start: NOW, end: NOW + 4 * HOUR } };
    expect(screenCandidate(long.w, fourHours)).toEqual({ phase: "Passed", alternates: [] });
  });

  test("a fragmented NYC presence needs one continuous minimum window to be selected", async () => {
    const run = async (tripEndHour: number) => {
      const input = emptyInput(NOW);
      input.members.push(
        ...["a", "b", "c"].map(id => baseMember(id, { homeCity: "nyc", joinedAt: NOW - 90 * DAY })),
        baseMember("conn", { homeCity: "nyc", joinedAt: NOW - 90 * DAY }),
      );
      input.facets.push({
        id: "f1", memberId: "conn", kind: "offer", value: "hosts gatherings",
        tags: ["host", "hosting"], scope: "shareable", confidence: 1, provenance: "said",
      });
      input.presence.push(
        ...["a", "b", "c"].map(memberId => ({ memberId, city: "nyc" as const, type: "home" as const, areas: ["Williamsburg"] })),
        { memberId: "conn", city: "nyc", type: "home", areas: ["SoHo"] },
        { memberId: "conn", city: "sf", type: "temporary", areas: ["SoMa"], from: NOW + HOUR, to: NOW + tripEndHour * HOUR },
      );
      return runEngine(input, { cities: ["nyc", "sf"], seed: 1 });
    };

    const fragmented = await run(166);
    expect(fragmented.runLog.funnel.byGenerator.network_growth).toBe(1);
    expect(fragmented.proposals.filter(p => p.kind === "network_growth")).toEqual([]);

    const continuous = await run(165);
    expect(continuous.runLog.funnel.byGenerator.network_growth).toBe(1);
    const selected = continuous.proposals.filter(p => p.kind === "network_growth");
    expect(selected).toHaveLength(1);
    expect(selected[0]!.participants).toEqual(["conn"]);
    expect(selected[0]!.city).toBe("nyc");
    expect(selected[0]!.window).toEqual({ start: NOW + 165 * HOUR, end: NOW + 168 * HOUR });
  });
});
