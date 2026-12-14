import { expect, test } from "vitest";
import { planEnjoyment } from "../src/plans.ts";
import type { Oracle } from "../src/oracle.ts";
import type { Persona } from "../src/persona.ts";

function persona(id: string): Persona {
  return {
    id,
    relationships: [],
    routine: { homeArea: "home", workArea: "work" },
    hidden: {
      trueAge: 30,
      interests: [],
      skills: [],
      desires: [],
      preferredGroupSize: 1,
      socialEnergy: 0,
      stratumArchetype: "test",
      economicCapital: 0,
      culturalEmbodied: 0,
      culturalInstitutional: 0,
      socialCapital: 0,
      symbolicPublicity: 0,
      peerPrestige: 0,
      compositeTier: 0,
      domainRungs: {},
      lifeStage: "early_career",
      activeTransitions: [],
      humorRegister: [],
      depthPreference: 0,
      attachmentStyle: "secure",
      spendComfortTier: "low",
      fitnessIntensity: 0,
      substanceProfile: { alcohol: "none", cannabis: "none", soberProtected: false },
      workIntensity: 0,
      weeklyAvailabilityMask: [],
      exchangeGoals: [],
      extractionPropensity: 0,
      discretionScore: 1,
      dunbarOpenSlots: 1,
    },
  } as unknown as Persona;
}

test("a repeated attendee is one person in the plan group", () => {
  const people = new Map([persona("a"), persona("b")].map(p => [p.id, p]));
  const groupSizes: number[] = [];
  const oracle = {
    persona: (id: string) => people.get(id),
    pairEnjoyment: (_a: Persona, _b: Persona, _category: string, ctx: { groupSize?: number }) => {
      groupSizes.push(ctx.groupSize ?? 0);
      return { e: 0.5, flags: [] };
    },
  } as unknown as Oracle;
  const plan = { id: "plan-1", area: "home" };
  const unique = planEnjoyment(oracle, 7, plan, ["a", "b"]);
  groupSizes.length = 0;
  const repeated = planEnjoyment(oracle, 7, plan, ["a", "b", "b", "a"]);
  expect(repeated).toEqual(unique);
  expect(groupSizes).toEqual([2, 2]);
});

test("unknown attendees do not change the known plan group", () => {
  const people = new Map([persona("a")].map(p => [p.id, p]));
  const oracle = {
    persona: (id: string) => people.get(id),
    pairEnjoyment: () => ({ e: 0.5, flags: [] }),
  } as unknown as Oracle;
  const plan = { id: "plan-2", area: "home" };
  expect(planEnjoyment(oracle, 7, plan, ["a", "missing", "a"])).toEqual(planEnjoyment(oracle, 7, plan, ["a"]));
});
