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
  "ok nvm",
  "yes never mind",
  "still in",
])("non-withdrawal %s keeps the accepted consent", async text => {
  const { w, oppId } = await acceptedProbe();
  await w.say("a", text);
  expect(w.log("probe_consent_withdrawn")).toEqual([]);
  expect(w.net.opps.get(oppId)?.stage).toBe("probing");
  await w.say("b", "yes");
  expect(w.meetings).toHaveLength(1);
});

async function bookedMeeting() {
  const w = new Mini([climber("a", "Ana Diaz"), climber("b", "Ben Ito")], { inlineJudge: simulatedReviewJudge({ exceptions: false }) });
  await w.onboard("a", "b");
  const oppId = w.propose(["a", "b"]);
  await w.answerProbes(["a", "b"]);
  expect(w.meetings).toHaveLength(1);
  expect(w.net.opps.get(oppId)?.stage).toBe("scheduled");
  return { w, oppId };
}

test.each(["nvm", "never mind", "forget it"])("booked member taking back a question with %s keeps the booking", async text => {
  const { w, oppId } = await bookedMeeting();
  await w.say("a", "where exactly is it?");
  await w.say("a", text);
  expect(w.log("probe_consent_withdrawn")).toEqual([]);
  expect(w.net.opps.get(oppId)?.stage).toBe("scheduled");
  expect(w.meetings).toHaveLength(1);
});

test("nvm after a question on a first probe keeps the probe open", async () => {
  const w = new Mini([climber("a", "Ana Diaz"), climber("b", "Ben Ito")], { inlineJudge: simulatedReviewJudge({ exceptions: false }) });
  await w.onboard("a", "b");
  const oppId = w.propose(["a", "b"]);
  expect(await w.runUntil(() => w.probed("a"))).toBe(true);
  await w.say("a", "what time would it be?");
  await w.say("a", "nvm");
  expect(w.log("probe_consent_withdrawn")).toEqual([]);
  expect(w.net.opps.get(oppId)?.stage).toBe("probing");
  await w.say("a", "yes");
  expect(await w.runUntil(() => w.probed("b"))).toBe(true);
  await w.say("b", "yes");
  expect(w.meetings).toHaveLength(1);
});

// spec/opportunityLifecycle.md, "A member can refuse a picked time before the reveal"
test("a picked time refused after acceptance is not booked", async () => {
  const { w, oppId } = await acceptedProbe();
  const offered = w.net.opps.get(oppId)?.offered?.["a"] ?? [];
  expect(offered.length).toBeGreaterThan(1);
  const [refused, kept] = [offered[0]!, offered[1]!];
  await w.say("a", `actually ${refused.label.split(" ")[0]} doesn't work for me`);
  expect(w.log("probe_time_refused").map(l => l.detail.oppId)).toEqual([oppId]);
  expect(w.net.opps.get(oppId)?.stage).toBe("probing");
  await w.say("b", "yes");
  expect(w.meetings).toHaveLength(1);
  expect(w.meetings[0]?.at).toBe(kept.start);
});

test("refusing every picked time after acceptance closes the proposal without a booking", async () => {
  const { w, oppId } = await acceptedProbe();
  await w.say("a", "none of those work");
  expect(w.log("probe_time_refused").map(l => l.detail.oppId)).toEqual([oppId]);
  expect(w.net.opps.get(oppId)?.stage).toBe("closed");
  await w.say("b", "yes");
  expect(w.meetings).toEqual([]);
});

test.each([
  "if Saturday doesn't work I will tell you",
  "Saturday sounds good",
  "Saturday doesn't work for him",
])("non-refusal %s after acceptance keeps the picked times", async text => {
  const { w, oppId } = await acceptedProbe();
  const offered = w.net.opps.get(oppId)?.offered?.["a"] ?? [];
  await w.say("a", text);
  expect(w.log("probe_time_refused")).toEqual([]);
  expect(w.net.opps.get(oppId)?.stage).toBe("probing");
  await w.say("b", "yes");
  expect(w.meetings).toHaveLength(1);
  expect(w.meetings[0]?.at).toBe(offered[0]?.start);
});
