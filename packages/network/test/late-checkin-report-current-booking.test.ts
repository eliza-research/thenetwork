import { expect, test } from "vitest";
import { DAY, HOUR } from "@thenetwork/core";
import { copy } from "../src/index.ts";
import { Mini } from "./mini.ts";

const person = (id: string, name: string) => ({
  id, name, age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], skills: ["belaying"],
  wants: [{ objective: "find a regular climbing partner", category: "hobby" as const }],
});

function donePair(id: string, other: string, meetingAt: number, feedbackFrom: string[]) {
  return {
    id, origin: "planner", kind: "intro", category: "hobby", objective: "a climbing session", detail: "a climbing session",
    participants: ["a", other], alternates: [], primed: ["a", other], status: [["a", "yes"], [other, "yes"]],
    explanations: {}, stage: "done", deadline: meetingAt, createdAt: meetingAt - DAY, score: 0.8,
    components: { fit: 0, mutualBenefit: 0, warmPath: 0, novelty: 0, timingFit: 0, activationCost: 0, interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 0 },
    generator: "fixture", exploration: false, sameDay: false, contacted: ["a", other], reminded: [], feedbackFrom,
    tags: [], replacements: 0, meetingAt, bookedTold: ["a", other], feedbackSent: true,
    feedbackPromptedAt: { a: meetingAt + 3 * HOUR },
  } as any;
}

test("a late check-in report follows the latest completed booking, not proposal order", async () => {
  const w = new Mini([person("a", "Ana Diaz"), person("b", "Ben Ito"), person("c", "Cy Moss")], { plans: false });
  await w.onboard("a", "b", "c");
  const now = w.clock.now();
  const st = w.net.exportState();
  for (const m of st.members) m.awaiting = undefined;
  // The Sunday booking with Ben was proposed first; the Wednesday booking with Cy was proposed
  // second. A pronoun-only late disclosure after the Sunday feedback is about Ben's booking.
  st.opps.push(donePair("latest-booking", "b", now - DAY, ["a"]));
  st.opps.push(donePair("earlier-booking", "c", now - 3 * DAY, []));
  w.net.importState(st);

  const from = w.mark();
  await w.say("a", "Actually he followed me home after");

  expect(w.to("a", from).map(s => s.body)).toContain(copy.reported(false));
  expect(w.net.safetyReports().filter(r => r.source === "check_in").map(r => [r.subjectId, r.opportunityId])).toEqual([["b", "latest-booking"]]);
  expect(w.net.exportState().opps.find(o => o.id === "earlier-booking")?.feedbackFrom).toEqual([]);
});
