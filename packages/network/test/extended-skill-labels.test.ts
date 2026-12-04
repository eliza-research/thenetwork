import { expect, test } from "vitest";
import { Mini } from "./mini.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import type { Understand, Understood } from "../src/extract.ts";

// Extended skills are not in the offline extractor's tables (classify.ts SKILL_LEX and the
// SKILLS label pass cover base skills only); in production they arrive through the LLM reader,
// which validates against ALL_SKILLS. Stand in that reader here so the member's message can
// teach the Network an extended skill, the way it does in production.
const readExtendedSkills: Understand = async (body: string): Promise<Understood> => ({
  wants: [],
  notWanted: [],
  interests: [],
  skills: /produce and mix music/i.test(body) ? ["producer_mixer"] : [],
});

async function setup() {
  const w = new Mini(
    [
      { id: "a", name: "Alice Able", age: 30, interests: ["climbing"] },
      { id: "b", name: "Boris Bell", age: 32, interests: ["climbing"], shareable: true },
    ],
    { inlineJudge: holdEveryItem.inline, onboardingRequests: false, understand: readExtendedSkills },
  );
  // Onboard, answering the welcome question with the skill each member states.
  await w.say("a", "hi!");
  await w.say("a", "I produce and mix music");
  await w.say("a", "Weekends, mostly.");
  await w.say("a", "One-on-one.");
  await w.say("b", "hi!");
  await w.say("b", "I play guitar");
  await w.say("b", "Weekends, mostly.");
  await w.say("b", "One-on-one.");
  return w;
}

test("extended skill facets carry the skill label, base skills are unchanged", async () => {
  const w = await setup();
  const input = () => w.net.engineInput(w.clock.now());
  const skillFacet = (memberId: string, tag: string) =>
    input().facets.find(
      (f) => f.memberId === memberId && f.kind === "skill" && f.tags.includes(tag),
    );
  // Extended skill: the facet shows the label, not the raw tag.
  expect(skillFacet("a", "producer_mixer")?.value).toBe("produces and mixes music");
  // Control: a base skill keeps the label it always had.
  expect(skillFacet("b", "guitar")?.value).toBe("plays guitar");
});
