import { describe, expect, test } from "vitest";
import { personaCard } from "../src/agent/llmAgent.ts";

describe("sim-personacard-pct-clamp", () => {
  test("sim-personacard-pct-clamp", () => {
    { const p = { name: "Ana", gender: "woman", homeCity: "sf", archetype: "new_in_city", public: { claimedAge: 30 }, routine: { homeArea: "Mission" }, hidden: { socialEnergy: Number.NaN, capacity: -1, interests: [], skills: [], desires: [], boundaries: [], romance: { optIn: false }, style: "terse", verbosity: 2, honesty: 1 } } as never; const card = personaCard(p); expect(card).not.toContain("NaN%"); expect(card).not.toContain("200%"); expect(card).not.toContain("-100%"); expect(card).toContain("100%"); }
    { const p = { name: "Ana", gender: "woman", homeCity: "sf", archetype: "new_in_city", public: { claimedAge: 30 }, routine: { homeArea: "Mission" }, hidden: { socialEnergy: 0.5, capacity: 0.25, interests: [], skills: [], desires: [], boundaries: [], romance: { optIn: false }, style: "terse", verbosity: 0.5, honesty: 1 } } as never; expect(personaCard(p)).toContain("Social energy 50%"); }
  });
});
