// spec/planFormation.md, "Alternates must fit the entire offered group": an alternate is
// compatible with every invitee and previously chosen alternate. Compatibility with an
// invitee is a Friend-lane pair value (graph.value); two alternates who can both be
// backfilled into the same group need that same pair value with each other, not only
// the eligibility half of the gate.
import { expect, test } from "vitest";
import { DAY } from "@thenetwork/core";
import { World } from "../src/world.ts";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { planProposals, type PlanEvidence, type Venue } from "../src/plans.ts";
import type { EngineInput } from "../src/types.ts";

test("plan alternates keep a pair value with each other, not only with the invitees", () => {
  const now = Date.UTC(2026, 9, 12, 13);
  const primaries = ["a", "b", "c", "d", "e", "f"];
  const ids = [...primaries, "g", "h"];
  // g and h each share their whole interest set with every primary, but only the
  // activity tag with each other, so g+h falls below the Friend utility floor
  // (pair value -1) while every g/h-to-primary pair values normally. Neither
  // blocks the other: the eligibility half of the gate passes them.
  const gTags = Array.from({ length: 12 }, (_, i) => `gtag${i}`);
  const hTags = Array.from({ length: 12 }, (_, i) => `htag${i}`);
  const tagsOf = (id: string) => id === "g" ? ["board_games", ...gTags]
    : id === "h" ? ["board_games", ...hTags]
    : ["board_games", ...gTags, ...hTags];
  const input: EngineInput = {
    now, intents: [], edges: [], recentProposals: [],
    members: ids.map(id => ({
      id, name: id, age: 30, homeCity: "nyc", state: "normal", joinedAt: now - 40 * DAY, unansweredProactive: 0,
      prefs: { categoriesOptIn: ["social"], quietHours: [22, 8], romanceOptIn: false,
        formats: ["small_group", "one_to_one"], maxTravelMinutes: 45, onlyWhenAsked: false },
    })),
    facets: ids.map(id => ({
      id: `${id}-interest`, memberId: id, kind: "interest", value: "I enjoy board_games",
      tags: tagsOf(id), scope: "shareable", confidence: 1, provenance: "said",
    })),
    presence: ids.map(id => ({ memberId: id, city: "nyc", type: "home", areas: ["manhattan"] })),
  };
  const w = new World(input, resolveConfig({ seed: 1 }), localEmbed);
  const value = (x: string, y: string) =>
    w.match.value(w.match.profileIn(x, "Friend")!, w.match.profileIn(y, "Friend")!);
  expect(value("g", "h")).toBeLessThan(0);
  for (const id of primaries) {
    expect(value("g", id)).toBeGreaterThanOrEqual(0);
    expect(value("h", id)).toBeGreaterThanOrEqual(0);
  }
  const evidence = new Map<string, PlanEvidence>(ids.map(memberId => [memberId, {
    memberId, tz: "America/New_York", quietHours: [22, 8],
    standing: [{ byDay: [0, 1, 2, 3, 4, 5, 6], startHour: 17, endHour: 22, source: "conversation", statedAt: now }],
  }]));
  const venue: Venue = {
    id: "cafe", city: "nyc", area: "manhattan", name: "Cafe", activities: ["board_game_cafe"],
    priceTier: 1, ageMin: 18, hours: { weekday: [9, 23], weekend: [9, 23] }, public: true,
    source: "curated", allAges: false, adultPlans: true, capacity: 6,
  };
  const plans = planProposals(w, { now, city: "nyc", tz: "America/New_York", evidence, venues: [venue] });
  expect(plans.length).toBeGreaterThan(0);
  for (const plan of plans) {
    expect(plan.alternates.includes("g") && plan.alternates.includes("h")).toBe(false);
    const seats = [...plan.invited, ...plan.alternates];
    for (let i = 0; i < seats.length; i++) for (let j = i + 1; j < seats.length; j++) {
      expect(value(seats[i]!, seats[j]!), `${seats[i]}+${seats[j]}`).toBeGreaterThanOrEqual(0);
    }
  }
});
