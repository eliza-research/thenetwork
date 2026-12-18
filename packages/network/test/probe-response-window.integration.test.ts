import { describe, expect, test } from "vitest";
import { HOUR } from "@thenetwork/core";
import { Mini, type Spec } from "./mini.ts";
import { copy } from "../src/copy.ts";
import { simulatedReviewJudge } from "../../engine/src/reviewJudge.ts";

const climber = (id: string, name: string): Spec => ({ id, name, age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], skills: ["belaying"],
  wants: [{ objective: "find a regular climbing partner", category: "hobby" }] });

async function probedPair(app: "ntwrk" | "love") {
  const love = app === "love";
  const people = love
    ? [{ ...climber("a", "Ana Diaz"), romance: { is: "woman", seeks: ["man"] } }, { ...climber("b", "Ben Ito"), romance: { is: "man", seeks: ["woman"] } }]
    : [climber("a", "Ana Diaz"), climber("b", "Ben Ito")];
  const w = new Mini(people, { app, inlineJudge: simulatedReviewJudge({ exceptions: false }) });
  await w.onboard("a", "b");
  w.propose(["a", "b"], love ? { category: "romance", objective: "a first date" } : {});
  expect(await w.runUntil(() => w.probed("a") || w.probed("b"))).toBe(true);
  const id = w.probed("a") ? "a" : "b";
  return { w, id, other: id === "a" ? "b" : "a" };
}

const lastAsk = (w: Mini, id: string, type: string) => w.to(id).filter(s => s.meta.type === type).at(-1)!;

async function tickAt(w: Mini, at: number) {
  w.clock.set(at);
  await w.net.tick(at);
}

describe("probeDispatch: A reply or an expired deadline settles the probe", () => {
  test.each([["ntwrk", 48], ["love", 24]] as const)("an unanswered %s probe expires %d hours after it went out", async (app, hours) => {
    const { w, id } = await probedPair(app);
    const probe = lastAsk(w, id, "probe");
    await tickAt(w, probe.t + hours * HOUR - 1);
    expect(w.probed(id)).toBe(true);
    expect(w.log("probe_answer").filter(l => l.detail.memberId === id)).toEqual([]);
    await tickAt(w, probe.t + hours * HOUR);
    expect(w.probed(id)).toBe(false);
    expect(w.log("probe_answer").filter(l => l.detail.memberId === id).map(l => l.detail.expired)).toEqual([true]);
  });

  test("an expired Slop probe replaced by an alternate still starts the pair rematch cooldown", async () => {
    const people = [
      { ...climber("a", "Ana Diaz"), romance: { is: "woman", seeks: ["man"] } },
      { ...climber("b", "Ben Ito"), romance: { is: "man", seeks: ["woman"] } },
      { ...climber("c", "Cora Lee"), romance: { is: "woman", seeks: ["man"] } },
      { ...climber("d", "Dan Park"), romance: { is: "man", seeks: ["woman"] } },
    ];
    const w = new Mini(people, { app: "slop", inlineJudge: simulatedReviewJudge({ exceptions: false }) });
    await w.onboard("a", "b", "c", "d");
    const oppId = w.propose(["a", "b"], { category: "romance", objective: "a first date", alternates: ["c", "d"] });
    expect(await w.runUntil(() => w.probed("a") || w.probed("b"))).toBe(true);
    const id = w.probed("a") ? "a" : "b";
    const probe = lastAsk(w, id, "probe");
    const deadline = probe.t + 24 * HOUR;
    await tickAt(w, deadline);
    // The alternate keeps the opportunity alive, so close() writes no expired record for a|b;
    // the cooldown mark is the only thing keeping the pair from an immediate rematch.
    const opp = w.net.exportState().opps.find(o => o.id === oppId)!;
    expect(opp.participants).not.toEqual(expect.arrayContaining(["a", "b"]));
    expect(w.net.exportState().declined).toContainEqual(["a|b", deadline]);
  });

  test("an unanswered time question ends 24 hours after it went out and keeps the yes", async () => {
    const { w, id, other } = await probedPair("ntwrk");
    await w.say(id, "Yes, but none of those times work for me");
    const question = lastAsk(w, id, "scheduling");
    expect(question).toBeDefined();
    expect(w.probed(id)).toBe(true);
    await tickAt(w, question.t + 24 * HOUR - 1);
    expect(w.probed(id)).toBe(true);
    expect(w.probed(other)).toBe(false);
    await tickAt(w, question.t + 24 * HOUR);
    expect(w.probed(other)).toBe(true);
    expect(w.log("probe_answer").filter(l => l.detail.memberId === id && l.detail.expired)).toEqual([]);
  });

  test.each([[48], [49]] as const)("an answer %d hours after the probe went out is not counted", async hours => {
    const { w, id } = await probedPair("ntwrk");
    const probe = lastAsk(w, id, "probe");
    w.clock.set(probe.t + hours * HOUR);
    const mark = w.mark();
    await w.say(id, "Yes I'm in!");
    expect(w.log("probe_answer").filter(l => l.detail.memberId === id && l.detail.yes === true)).toEqual([]);
    expect(w.log("probe_answer").filter(l => l.detail.memberId === id).map(l => l.detail.expired)).toEqual([true]);
    expect(w.probed(id)).toBe(false);
    expect(w.to(id, mark).map(s => s.body)).toEqual([copy.probeEnded]);
    expect(w.meetings).toEqual([]);
  });

  test("an answer one minute before the deadline still counts", async () => {
    const { w, id } = await probedPair("ntwrk");
    const probe = lastAsk(w, id, "probe");
    w.clock.set(probe.t + 48 * HOUR - 60_000);
    await w.say(id, "Yes I'm in!");
    expect(w.log("probe_answer").filter(l => l.detail.memberId === id && l.detail.yes === true)).toHaveLength(1);
  });

  test("an answer received one minute before the deadline but processed five minutes after still counts", async () => {
    const { w, id } = await probedPair("ntwrk");
    const probe = lastAsk(w, id, "probe");
    const deadline = probe.t + 48 * HOUR;
    const processedAt = deadline + 5 * 60_000;
    w.clock.set(processedAt);
    await w.net.onInbound({
      id: "timely-received-late-processed",
      memberId: id,
      body: "Yes I'm in!",
      ts: processedAt,
      signedReceivedAt: deadline - 60_000,
      channel: "sms",
    });
    expect(w.log("probe_answer").filter(l => l.detail.memberId === id && l.detail.yes === true)).toHaveLength(1);
    expect(w.log("probe_answer").filter(l => l.detail.memberId === id && l.detail.expired)).toEqual([]);
  });

  test("a post-tick late answer received between the deadline and the tick still hears that the probe ended", async () => {
    const { w, id } = await probedPair("ntwrk");
    const probe = lastAsk(w, id, "probe");
    const deadline = probe.t + 48 * HOUR;
    const tickTime = deadline + 30 * 60_000;
    await tickAt(w, tickTime);
    const mark = w.mark();
    const processedAt = tickTime + 5 * 60_000;
    w.clock.set(processedAt);
    await w.net.onInbound({
      id: "between-deadline-and-tick",
      memberId: id,
      body: "Yes I'm in!",
      ts: processedAt,
      signedReceivedAt: deadline + 10 * 60_000,
      channel: "sms",
    });
    expect(w.to(id, mark).map(s => s.body)).toEqual([copy.probeEnded]);
  });

  test("a time pick 24 hours after the time question went out keeps the yes without the pick", async () => {
    const { w, id, other } = await probedPair("ntwrk");
    await w.say(id, "Yes, but none of those times work for me");
    const question = lastAsk(w, id, "scheduling");
    w.clock.set(question.t + 24 * HOUR);
    await w.say(id, "The first one works for me");
    expect(w.log("time_answer").filter(l => l.detail.memberId === id)).toEqual([]);
    expect(w.probed(id)).toBe(false);
    expect(w.probed(other)).toBe(true);
  });

  test("a refusal after 24h time-question expiry before tick withdraws the accepted probe", async () => {
    const { w, id, other } = await probedPair("ntwrk");
    await w.say(id, "Yes, but none of those times work for me");
    const question = lastAsk(w, id, "scheduling");
    w.clock.set(question.t + 24 * HOUR);
    const mark = w.mark();
    await w.say(id, "No thanks");
    expect(w.log("probe_consent_withdrawn").map(l => l.detail.memberId)).toEqual([id]);
    expect(w.to(id, mark).some(s => s.body.includes("won't go ahead"))).toBe(true);
    expect([...w.net.opps.values()].every(o => o.stage === "closed")).toBe(true);
    await w.say(other, "yes");
    expect(w.meetings).toEqual([]);
  });
});
