import { describe, expect, test } from "vitest";
import { HOUR } from "@thenetwork/core";
import { buildWorld, DEFAULT_CONFIG, localEmbed } from "@thenetwork/engine";
import { Mini, type Spec } from "./mini.ts";
import { copy } from "../src/copy.ts";
import { simulatedReviewJudge } from "../../engine/src/reviewJudge.ts";
import { probeReplyReceiptKey } from "../src/network.ts";

const climber = (id: string, name: string): Spec => ({ id, name, age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], skills: ["belaying"],
  wants: [{ objective: "find a regular climbing partner", category: "hobby" }] });

async function probedPair(app: "ntwrk" | "slop") {
  const slop = app === "slop";
  const people = slop
    ? [{ ...climber("a", "Ana Diaz"), romance: { is: "woman", seeks: ["man"] } }, { ...climber("b", "Ben Ito"), romance: { is: "man", seeks: ["woman"] } }]
    : [climber("a", "Ana Diaz"), climber("b", "Ben Ito")];
  const w = new Mini(people, { app, inlineJudge: simulatedReviewJudge({ exceptions: false }) });
  await w.onboard("a", "b");
  const oppId = w.propose(["a", "b"], slop ? { category: "romance", objective: "a first date" } : {});
  expect(await w.runUntil(() => w.probed("a") || w.probed("b"))).toBe(true);
  const id = w.probed("a") ? "a" : "b";
  return { w, id, oppId, other: id === "a" ? "b" : "a" };
}

const lastAsk = (w: Mini, id: string, type: string) => w.to(id).filter(s => s.meta.type === type).at(-1)!;

async function tickAt(w: Mini, at: number) {
  w.clock.set(at);
  await w.net.tick(at);
}

describe("matchingHistory: Use what each invitee did", () => {
  const history = (w: Mini) => buildWorld(w.net.engineInput(w.clock.now()), DEFAULT_CONFIG, localEmbed);

  test.each(["at deadline", "too late", "clarified"] as const)("only an accepted question can expire unanswered (%s)", async scenario => {
    const { w, id, oppId } = await probedPair("ntwrk");
    const slot = w.net.memberList().find(member => member.id === id)!.awaiting!;
    const key = probeReplyReceiptKey(oppId, id, slot);
    const deadline = slot.at + 48 * HOUR;
    const acceptedAt = scenario === "clarified" ? slot.at : deadline + Number(scenario === "too late");
    w.net.init({ ...w.ctx(), initialInviteReceipt: message => message === key ? { kind: "accepted", at: acceptedAt } : undefined });
    if (scenario === "clarified") {
      await w.say(id, "How about next week instead?");
      expect(w.probed(id)).toBe(true);
    }
    await tickAt(w, deadline + HOUR);
    w.restart();
    const world = history(w);
    const unanswered = scenario === "too late" ? [] : [id];
    expect(world.interactions.find(row => row.id === oppId)).toMatchObject({ outcome: "expired", declinedBy: [], noResponse: unanswered });
    expect([...world.memberCategoryDeclines.keys()]).toEqual(unanswered);
    expect(w.log("probe_answer").filter(row => row.detail.expired)).toHaveLength(unanswered.length);
    if (scenario === "clarified") expect(w.net.memberList().find(member => member.id === id)!.unanswered).toBe(0);
  });

  test.each(["no", "private block"] as const)("a partial acceptance followed by %s preserves each member's history", async scenario => {
    const { w, id, other, oppId } = await probedPair("ntwrk");
    await w.say(id, "yes");
    expect(await w.runUntil(() => w.probed(other))).toBe(true);
    const at = w.clock.now();
    const mark = w.mark();
    await w.say(other, scenario === "no" ? "No thanks" : id === "a" ? "block Ana" : "block Ben");
    w.restart();
    const world = history(w);
    const record = world.interactions.find(row => row.id === oppId);
    if (scenario === "no") {
      expect(record).toMatchObject({ outcome: "declined", declinedBy: [other], declinedAt: { [other]: at } });
      expect([...world.memberCategoryDeclines.keys()]).toEqual([other]);
      expect(world.memberCategoryDeclines.get(other)?.get("hobby")).toBe(at);
    } else {
      expect(w.net.opps.get(oppId)?.closedReason).toBe("blocked");
      expect(record).toMatchObject({ outcome: "expired", declinedBy: [], noResponse: [] });
      expect(world.memberCategoryDeclines.size).toBe(0);
      expect(w.to(id, mark)).toEqual([]);
    }
  });
});

describe("probeReply: A regular probe needs a receipt before a member can answer", () => {
  test("the second yes cannot reveal a pair before the second invitation arrives", async () => {
    const { w, id, other, oppId } = await probedPair("ntwrk");
    await w.say(id, "Yes I am in");
    expect(await w.runUntil(() => w.probed(other))).toBe(true);
    const slot = w.net.memberList().find(member => member.id === other)!.awaiting!;
    const key = probeReplyReceiptKey(oppId, other, slot);
    const acceptedAt = w.clock.now() + HOUR;
    w.net.init({ ...w.ctx(), initialInviteReceipt: message => message === key && w.clock.now() >= acceptedAt
      ? { kind: "accepted", at: acceptedAt } : undefined });
    const mark = w.mark();
    await w.say(other, "Yes I am in");
    expect(w.probed(other)).toBe(true);
    expect(w.meetings).toEqual([]);
    expect(w.sent.slice(mark).filter(row => row.meta.type === "proposal")).toEqual([]);
    w.clock.set(acceptedAt);
    await w.say(other, "Yes I am in");
    expect(w.meetings).toHaveLength(1);
    expect(w.meetings[0]?.participants.toSorted()).toEqual([id, other].toSorted());
  });

  test.each(["No thanks", "Yes I am in", "👍"] as const)("a reaction cannot answer a delivered probe (%s)", async body => {
    const { w, id, oppId } = await probedPair("ntwrk");
    const slot = w.net.memberList().find(member => member.id === id)!.awaiting!;
    await w.net.onInbound({ id: "probe-reaction", memberId: id, channel: "imessage", body,
      reaction: { kind: "like", to: slot.probeReceiptId! }, ts: w.clock.now() });
    expect(w.probed(id)).toBe(true);
    expect(w.log("probe_answer")).toEqual([]);
    expect(w.net.opps.get(oppId)?.status.get(id)).toBe("probing");
    await w.say(id, "Yes I am in");
    expect(w.net.opps.get(oppId)?.status.get(id)).toBe("available");
  });

  test.each(["pick", "withdraw"])("a replacement time question needs its own receipt and preserves the first consent (%s)", async action => {
    const { w, id, other, oppId } = await probedPair("ntwrk");
    const slot = () => w.net.memberList().find(member => member.id === id)!.awaiting!;
    const first = slot();
    const receipts = new Map([[probeReplyReceiptKey(oppId, id, first), first.at]]);
    const loadReceipts = () => w.net.init({ ...w.ctx(), initialInviteReceipt: key => {
      const at = receipts.get(key);
      return at === undefined ? undefined : { kind: "accepted", at };
    } });
    loadReceipts();
    const agreedAt = first.at + HOUR;
    w.clock.set(agreedAt + 1000);
    await w.net.onInbound({ id: "original-consent", memberId: id, body: "Yes, but none of those times work for me",
      ts: w.clock.now(), signedReceivedAt: agreedAt, channel: "sms" });
    const retry = slot();
    expect(retry.probeReceiptId).not.toBe(first.probeReceiptId);
    expect(lastAsk(w, id, "scheduling").meta.proposalId).toBe(oppId);
    w.restart();
    loadReceipts();
    w.clock.advance(HOUR);
    await w.net.onInbound({ id: "old-no", memberId: id, body: "No thanks", ts: w.clock.now(), signedReceivedAt: agreedAt - 1, channel: "sms" });
    await w.net.onInbound({ id: "future-no", memberId: id, body: "No thanks", ts: w.clock.now(), signedReceivedAt: w.clock.now() + 1, channel: "sms" });
    await w.say(id, "No, Tuesday instead");
    await w.say(id, "No, none of those times work");
    await w.say(id, "The first one works for me");
    expect(w.log("time_answer")).toEqual([]);
    expect(w.log("probe_consent_withdrawn")).toEqual([]);
    expect(w.probed(id)).toBe(true);
    expect(w.probed(other)).toBe(false);
    if (action === "withdraw") {
      await w.net.onInbound({ id: "withdraw-before-times", memberId: id, body: "No thanks",
        ts: w.clock.now(), signedReceivedAt: agreedAt + 1, channel: "sms" });
      expect(w.log("probe_consent_withdrawn").map(row => row.detail.memberId)).toEqual([id]);
      expect(w.net.opps.get(oppId)?.stage).toBe("closed");
      expect(w.net.exportState().interactions.find(row => row.id === oppId)).toMatchObject({
        outcome: "declined", declinedBy: [id], declinedAt: { [id]: agreedAt + 1 },
      });
      await tickAt(w, retry.at + 24 * HOUR);
      expect(w.probed(other)).toBe(false);
      expect(w.meetings).toEqual([]);
      return;
    }
    receipts.set(probeReplyReceiptKey(oppId, id, retry), w.clock.now());
    await w.say(id, "The first one works for me");
    expect(w.log("time_answer").map(row => row.detail.picked)).toEqual([["a"]]);
    expect(w.probed(other)).toBe(true);
  });
});

describe("probeDispatch: A reply or an expired deadline settles the probe", () => {
  test.each([["ntwrk", 48], ["slop", 24]] as const)("an unanswered %s probe expires %d hours after it went out", async (app, hours) => {
    const { w, id } = await probedPair(app);
    const probe = lastAsk(w, id, "probe");
    await tickAt(w, probe.t + hours * HOUR - 1);
    expect(w.probed(id)).toBe(true);
    expect(w.log("probe_answer").filter(l => l.detail.memberId === id)).toEqual([]);
    await tickAt(w, probe.t + hours * HOUR);
    expect(w.probed(id)).toBe(false);
    expect(w.log("probe_answer").filter(l => l.detail.memberId === id).map(l => l.detail.expired)).toEqual([true]);
  });

  test("an unanswered time question ends 24 hours after it went out and keeps the yes", async () => {
    const { w, id, other } = await probedPair("ntwrk");
    await w.say(id, "Yes, but none of those times work for me");
    const question = lastAsk(w, id, "scheduling");
    expect(question).toBeDefined();
    expect(question.meta.proposalId).toBe(lastAsk(w, id, "probe").meta.probe!.key);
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
