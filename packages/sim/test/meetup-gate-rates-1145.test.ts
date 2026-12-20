import { describe, expect, test } from "vitest";
import { meetupOfficialGates } from "../src/apps/meetup/gates.ts";

const metrics = (over: Record<string, number>) =>
  new Proxy(over, { get: (target, key) => (key in target ? target[key as string] : 0) }) as unknown as Parameters<typeof meetupOfficialGates>[0];
const gate = (over: Record<string, number>, id: string) =>
  meetupOfficialGates(metrics(over), { quick: false }).find(g => g.id === id)!;

describe("meetup gate rates", () => {
  test("a fit, acceptance, or recovery rate above 100% fails instead of passing", () => {
    expect(gate({ hobbyVenueFitRate: 1.5, pokemonTcgCitiesHit: 5 }, "meetup_hobby_venue_fit").pass).toBe(false);
    expect(gate({ hobbyVenueFitRate: 0.9, pokemonTcgCitiesHit: 5 }, "meetup_hobby_venue_fit").pass).toBe(true);
    expect(gate({ pivotAcceptanceRate: 1.2 }, "meetup_pivot_bound_and_acceptance").pass).toBe(false);
    expect(gate({ noshowsSimulated: 4, noshowRecoveryRate: 1.25 }, "meetup_noshow_stranding_recovery_rate").pass).toBe(false);
  });
});
