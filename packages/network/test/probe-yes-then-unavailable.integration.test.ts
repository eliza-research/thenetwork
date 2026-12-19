import { describe, expect, test } from "vitest";
import { Mini, type Spec } from "./mini.ts";
import { simulatedReviewJudge } from "../../engine/src/reviewJudge.ts";

const climber = (id: string, name: string): Spec => ({ id, name, age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], skills: ["belaying"],
  wants: [{ objective: "find a regular climbing partner", category: "hobby" }] });

async function probedPair() {
  const w = new Mini([climber("a", "Ana Diaz"), climber("b", "Ben Ito")], { inlineJudge: simulatedReviewJudge({ exceptions: false }) });
  await w.onboard("a", "b");
  w.propose(["a", "b"]);
  expect(await w.runUntil(() => w.probed("a") || w.probed("b"))).toBe(true);
  const id = w.probed("a") ? "a" : "b";
  return { w, id, other: id === "a" ? "b" : "a" };
}

// spec/probeReply.md, "A model reading cannot replace a definite or qualified answer": a yes followed by a
// statement that the member is not available is a conflicting signal, so the member is asked again.
describe("probeReply: a yes followed by a stated conflict is not a booking", () => {
  test.each([
    "Sounds fun but I have plans", "I'd love to, but I already have plans", "Sounds great! I've got work though",
    "Yes but I have a shift that day", "Love to. Sadly I'm working", "Sounds fun, but I'll be away that week",
    "I'm at work. Sounds fun but I have plans", "I'm at work. I'd love to, but I have a meeting that day.",
  ])("%j asks again", async text => {
    const { w, id, other } = await probedPair();
    const mark = w.mark();
    await w.say(id, text);
    expect(w.to(id, mark).map(s => s.meta.type)).toEqual(["question"]);
    expect(w.log("probe_answer").filter(l => l.detail.memberId === id)).toEqual([]);
    expect(w.probed(other)).toBe(false);
    expect(w.meetings).toEqual([]);
  });

  test.each([
    "Sounds fun!", "Yes! I don't have plans that day", "Sounds fun, I have plans to be there early",
    "Sure, I'm working from home so any time works", "Yes, I have work but I can make it", "Sure, I have plans but I can move them",
  ])("%j is still a yes", async text => {
    const { w, id, other } = await probedPair();
    await w.say(id, text);
    expect(w.log("probe_answer").filter(l => l.detail.memberId === id).map(l => l.detail.yes)).toEqual([true]);
    expect(await w.runUntil(() => w.probed(other))).toBe(true);
  });
});
