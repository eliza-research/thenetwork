import { expect, test } from "vitest";
import { Mini } from "./mini.ts";
import { parseProbeReply } from "../src/classify.ts";
import { simulatedReviewJudge } from "../../engine/src/reviewJudge.ts";

const climber = (id: string, name: string) => ({ id, name, age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], skills: ["belaying"], wants: [{ objective: "find a regular climbing partner", category: "hobby" as const }] });

test.each([
  ["I am keen on cooking", "I'm keen!"],
  ["I'm up for this job interview", "I'm up for this"],
  ["I'm totally in pain", "I'm totally in"],
])("only a direct reply can advance a probe after %j", async (description, agreement) => {
  const w = new Mini([climber("a", "Ana Diaz"), climber("b", "Ben Ito")], { inlineJudge: simulatedReviewJudge({ exceptions: false }) });
  await w.onboard("a", "b");
  w.propose(["a", "b"]);
  expect(await w.runUntil(() => w.probed("a"))).toBe(true);
  await w.say("a", description);
  expect(w.probed("b")).toBe(false);
  await w.say("a", agreement);
  expect(await w.runUntil(() => w.probed("b"))).toBe(true);
});

// spec/probeReply.md, "A model reading cannot replace a definite or qualified answer": the rule reader
// must read a complete yes itself, because a model cannot replace its qualified reading.
test.each(["Yes! I'm up for it", "Yep, I'm up for it", "Sure. I'm so in", "Sounds great, I'm up for that"])(
  "a yes word before a complete agreement advances a probe (%j)", async agreement => {
    const w = new Mini([climber("a", "Ana Diaz"), climber("b", "Ben Ito")], { inlineJudge: simulatedReviewJudge({ exceptions: false }) });
    await w.onboard("a", "b");
    w.propose(["a", "b"]);
    expect(await w.runUntil(() => w.probed("a"))).toBe(true);
    const from = w.mark();
    await w.say("a", agreement);
    expect(await w.runUntil(() => w.probed("b"))).toBe(true);
    expect(w.to("a", from).some(s => s.body.includes("is that a yes or a no"))).toBe(false);
  },
);

test.each(["She said yes! I'm up for it", "Yes! I'm up for it?", "Yes! I'm so in pain"])(
  "a reported, questioned or descriptive reply after a yes word does not advance a probe (%j)", async text => {
    const w = new Mini([climber("a", "Ana Diaz"), climber("b", "Ben Ito")], { inlineJudge: simulatedReviewJudge({ exceptions: false }) });
    await w.onboard("a", "b");
    w.propose(["a", "b"]);
    expect(await w.runUntil(() => w.probed("a"))).toBe(true);
    await w.say("a", text);
    expect(w.probed("b")).toBe(false);
  },
);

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
  const mark = w.mark();
  await w.say("a", "none of those work");
  expect(w.log("probe_time_refused").map(l => l.detail.oppId)).toEqual([oppId]);
  expect(w.net.opps.get(oppId)?.stage).toBe("closed");
  await w.net.tick(w.clock.now() + 60_000);
  expect(w.to("a", mark)).toHaveLength(1);
  await w.say("b", "yes");
  expect(w.meetings).toEqual([]);
});

test("a subset neither refusal refuses only the named times", () => {
  const sat = Date.UTC(2026, 11, 5, 15);
  const options = [
    { key: "sat", start: sat, end: sat + 3_600_000, label: "Saturday 10am" },
    { key: "sun", start: sat + 86_400_000, end: sat + 90_000_000, label: "Sunday 10am" },
    { key: "mon", start: sat + 172_800_000, end: sat + 176_400_000, label: "Monday 10am" },
  ];
  const ctx = { now: Date.UTC(2026, 11, 1), tz: "UTC" };
  expect(parseProbeReply("neither Saturday nor Sunday works", options, false, ctx).refusedKeys).toEqual(["sat", "sun"]);
  expect(parseProbeReply("none of those work", options, false, ctx).refusedKeys).toEqual(["sat", "sun", "mon"]);
  expect(parseProbeReply("Saturday doesn't work for my schedule", options, false, ctx).refusedKeys).toEqual(["sat"]);
  expect(parseProbeReply("Saturday doesn't work for my flight", options, false, ctx).refusedKeys).toEqual(["sat"]);
  expect(parseProbeReply("Saturday doesn't work for business", options, false, ctx).refusedKeys).toEqual(["sat"]);
  expect(parseProbeReply("sorry for flaking, Saturday doesn't work for me", options, false, ctx).refusedKeys).toEqual(["sat"]);
  expect(parseProbeReply("none of those work for him", options, false, ctx).refusedKeys).toBeUndefined();
  expect(parseProbeReply("Saturday doesn't work for my friend", options, false, ctx).refusedKeys).toBeUndefined();
  expect(parseProbeReply("Saturday doesn't work for Ben", options, false, ctx).refusedKeys).toBeUndefined();
  expect(parseProbeReply("none of those work for my friend", options, false, ctx).refusedKeys).toBeUndefined();
  expect(parseProbeReply("none of those work for Ben", options, false, ctx).refusedKeys).toBeUndefined();
  expect(parseProbeReply("if not Saturday I'll tell you", options, false, ctx).refusedKeys).toBeUndefined();
  expect(parseProbeReply("not Saturday for my friend", options, false, ctx).refusedKeys).toBeUndefined();
  expect(parseProbeReply("not Saturday for Ben", options, false, ctx).refusedKeys).toBeUndefined();
  expect(parseProbeReply("yes, but not Sunday", options, false, ctx).refusedKeys).toEqual(["sun"]);
  expect(parseProbeReply("other times please", options, false, ctx).refusedKeys).toBeUndefined();
});

test.each([
  "if Saturday doesn't work I will tell you",
  "if not Saturday I'll tell you",
  "Saturday sounds good",
  "Saturday doesn't work for him",
  "Saturday doesn't work for my friend",
  "Saturday doesn't work for Ben",
  "not Saturday for my friend",
  "not Saturday for Ben",
  "none of those work for him",
  "none of those work for my friend",
  "none of those work for Ben",
  "other times please",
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

test.each([
  "actually Saturday doesn't work for my schedule",
  "actually Saturday doesn't work for my flight",
  "actually Saturday doesn't work for business",
  "sorry for flaking, Saturday doesn't work for me",
])("own refusal %s after acceptance drops the refused picked time", async template => {
  const { w, oppId } = await acceptedProbe();
  const offered = w.net.opps.get(oppId)?.offered?.["a"] ?? [];
  expect(offered.length).toBeGreaterThan(1);
  const [refused, kept] = [offered[0]!, offered[1]!];
  const day = refused.label.split(" ")[0]!;
  await w.say("a", template.replace("Saturday", day));
  expect(w.log("probe_time_refused").map(l => l.detail.oppId)).toEqual([oppId]);
  expect(w.net.opps.get(oppId)?.stage).toBe("probing");
  await w.say("b", "yes");
  expect(w.meetings).toHaveLength(1);
  expect(w.meetings[0]?.at).toBe(kept.start);
});
