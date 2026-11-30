// spec/opportunityLifecycle.md, "A member can withdraw probe consent before the reveal"
import { expect, test } from "vitest";
import { Mini } from "./mini.ts";
import { simulatedReviewJudge } from "../../engine/src/reviewJudge.ts";

const climber = (id: string, name: string) => ({ id, name, age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], skills: ["belaying"], wants: [{ objective: "find a regular climbing partner", category: "hobby" as const }] });

async function acceptedProbe() {
  const w = new Mini([climber("a", "Ana Diaz"), climber("b", "Ben Ito")], { inlineJudge: simulatedReviewJudge({ exceptions: false }) });
  await w.onboard("a", "b");
  w.propose(["a", "b"]);
  expect(await w.runUntil(() => w.probed("a"))).toBe(true);
  await w.say("a", "yes");
  expect(await w.runUntil(() => w.probed("b"))).toBe(true);
  const oppId = [...w.net.opps.values()].find(o => o.stage === "probing")?.id;
  if (!oppId) throw new Error("Expected a probing opportunity.");
  return { w, oppId };
}

test.each([
  "never mind",
  "not anymore",
  "forget it",
  "leave me out",
  "drop me out",
  "I'm done",
  "take me off",
  "withdrawing from this",
])("withdrawal %s after acceptance closes the proposal before the reveal", async text => {
  const { w, oppId } = await acceptedProbe();
  const from = w.mark();
  await w.say("a", text);
  expect(w.log("probe_consent_withdrawn").map(l => l.detail.oppId)).toEqual([oppId]);
  expect(w.net.opps.get(oppId)?.stage).toBe("closed");
  expect(w.to("a", from).some(s => s.body.includes("won't go ahead"))).toBe(true);
  expect(w.to("b", from).some(s => s.body.includes("Ana"))).toBe(false);
  await w.say("b", "yes");
  expect(w.meetings).toEqual([]);
});

test.each([
  "don't drop me out",
  "never mind if it rains",
  "never mind, I'm still in",
  "still in",
])("non-withdrawal %s keeps the accepted consent", async text => {
  const { w, oppId } = await acceptedProbe();
  await w.say("a", text);
  expect(w.log("probe_consent_withdrawn")).toEqual([]);
  expect(w.net.opps.get(oppId)?.stage).toBe("probing");
  await w.say("b", "yes");
  expect(w.meetings).toHaveLength(1);
});
