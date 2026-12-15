import { describe, expect, test } from "vitest";
import { meetupOfficialGates } from "../src/apps/meetup/gates.ts";

describe("sim-meetup-gate-rate-over-one", () => {
  test("sim-meetup-gate-rate-over-one", () => {
    { const base = { hobbyVenueFitRate: 2, pokemonTcgCitiesHit: 5, slopNonActivityGameStorePicks: 0, sparseCityMatchLift: 0, sparseMeetupPerMemberMonth: 0, sparseBaselinePerMemberMonth: 0 } as never; const gate = meetupOfficialGates(base, { quick: true }).find((g) => g.id === "meetup_hobby_venue_fit"); expect(gate?.pass).toBe(false); }
    { const base = { hobbyVenueFitRate: 0.9, pokemonTcgCitiesHit: 5, slopNonActivityGameStorePicks: 0, sparseCityMatchLift: 0, sparseMeetupPerMemberMonth: 0, sparseBaselinePerMemberMonth: 0 } as never; const gate = meetupOfficialGates(base, { quick: true }).find((g) => g.id === "meetup_hobby_venue_fit"); expect(gate?.pass).toBe(true); }
  });
});
