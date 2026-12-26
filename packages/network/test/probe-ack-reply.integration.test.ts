// A bare acknowledgement answers the last message the Network sent (spec/models/opportunity.md,
// readProbe). NYC world, seed 3: a member with a probe waiting asked for something else, got an
// answer, and wrote "Thanks! 👍💯". The Network read the thanks as a yes to the probe, booked the
// plan and named the member to the other person; the member's real answer to the probe was a no.
import { expect, test } from "vitest";
import { parseReply } from "../../core/src/replies.ts";
import { Mini } from "./mini.ts";
import { simulatedReviewJudge } from "../../engine/src/reviewJudge.ts";

const climber = (id: string, name: string) => ({ id, name, age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], skills: ["belaying"], wants: [{ objective: "find a regular climbing partner", category: "hobby" as const }] });

test("a thanks for another message is not a yes to the waiting probe", async () => {
  const w = new Mini([climber("a", "Ana Diaz"), climber("b", "Ben Ito")], { inlineJudge: simulatedReviewJudge({ exceptions: false }) });
  await w.onboard("a", "b");
  w.propose(["a", "b"]);
  expect(await w.runUntil(() => w.probed("a"))).toBe(true);
  await w.say("a", "yes");
  expect(await w.runUntil(() => w.probed("b"))).toBe(true);
  const from = w.mark();
  await w.say("b", "Still hoping to meet someone to date. Anything come up?");
  expect(w.to("b", from).length).toBeGreaterThan(0);
  await w.say("b", "Thanks! 👍💯");
  expect(w.log("probe_answer").filter(l => l.detail.memberId === "b")).toEqual([]);
  expect(w.meetings).toEqual([]);
  expect(w.to("a", from).some(s => s.body.includes("Ben"))).toBe(false);
  // The probe still waits for b's own answer, and a clear yes to it books the plan.
  await w.say("b", "yes");
  expect(w.log("probe_answer").filter(l => l.detail.memberId === "b").map(l => l.detail.yes)).toEqual([true]);
});

// spec/probeDispatch.md, "A threaded reply stays with the invitation it answers"
test("an earlier thread cannot answer or clarify a newer invitation", async () => {
  const w = new Mini([climber("a", "Ana Diaz"), climber("b", "Ben Ito")], { inlineJudge: simulatedReviewJudge({ exceptions: false }) });
  await w.onboard("a", "b");
  const old = w.to("a").at(-1)!.deliveryId;
  const id = w.propose(["a", "b"]);
  expect(await w.runUntil(() => w.probed("a"))).toBe(true);
  const original = w.net.member("a").awaiting?.probeReceiptId;
  expect(original).toBeTruthy();
  expect(old).toBeTruthy();
  expect(old).not.toBe(original);
  const answers = () => w.log("probe_answer").filter(row => row.detail.memberId === "a" && row.detail.oppId === id);
  const replies = w.mark();
  await w.say("a", "See you there.", old);
  await w.say("a", "yes", null);
  await w.say("a", "yes", old);
  expect(answers()).toEqual([]);
  expect(w.to("a", replies).filter(item => item.meta.proposalId === id)).toEqual([]);
  expect(w.net.member("a").awaiting?.probeReceiptId).toBe(original);
  w.restart();
  await w.say("a", "no", original);
  expect(answers().map(row => row.detail.yes)).toEqual([false]);
  expect(w.meetings).toEqual([]);
});

test("a direct answer to the current clarification survives a restart", async () => {
  const w = new Mini([climber("a", "Ana Diaz"), climber("b", "Ben Ito")], { inlineJudge: simulatedReviewJudge({ exceptions: false }) });
  await w.onboard("a", "b");
  const id = w.propose(["a", "b"]);
  expect(await w.runUntil(() => w.probed("a"))).toBe(true);
  const original = w.net.member("a").awaiting?.probeReceiptId;
  await w.say("a", "See you there.", original);
  const clarification = w.to("a").at(-1)!.deliveryId;
  expect(clarification).toBeTruthy();
  expect(clarification).not.toBe(original);
  w.restart();
  await w.say("a", "yes", clarification);
  expect(w.log("probe_answer").filter(row => row.detail.memberId === "a" && row.detail.oppId === id).map(row => row.detail.yes)).toEqual([true]);
});

test("a bare thanks right after the probe still answers it", async () => {
  const w = new Mini([climber("a", "Ana Diaz"), climber("b", "Ben Ito")], { inlineJudge: simulatedReviewJudge({ exceptions: false }) });
  await w.onboard("a", "b");
  w.propose(["a", "b"]);
  expect(await w.runUntil(() => w.probed("a"))).toBe(true);
  await w.say("a", "yes");
  expect(await w.runUntil(() => w.probed("b"))).toBe(true);
  await w.say("b", "👍");
  expect(w.log("probe_answer").filter(l => l.detail.memberId === "b").map(l => l.detail.yes)).toEqual([true]);
});

test.each([
  ["deal me out", "no"],
  ["go ahead without me", "no"],
  ["Yes, go ahead without me, thanks.", "no"],
  ["Afraid not.", "no"],
  ["I'm afraid not, thanks.", "no"],
  ["Not a chance!", "no"],
  ["No chance.", "no"],
  ["Not a chance. Great!", "unsure"],
  ["Great. Not a chance.", "unsure"],
  ["“Not a chance. Great!”", "unsure"],
  ["Ana said, “Afraid not.” I can make it.", "yes"],
  ["I can't see why not", "yes"],
  ["Why the heck not!", "yes"],
  ["Let's do that.", "yes"],
  ["That would work for me.", "yes"],
  ["That wouldn't work for me.", "no"],
  ["Let's not do that.", "no"],
  ["That would be great if I get a ride.", "unsure"],
  ["Deal!", "yes"],
  ["Go ahead.", "yes"],
  ["“Go ahead without me. Yes.”", "unsure"],
  ["Ana said, 'Deal me out.'", "unsure"],
  ["Ana said go ahead without me.", "unsure"],
  ["Don't deal me out.", "unsure"],
  ["Yes, please don’t go ahead without me.", "unsure"],
  ["She said, “Go ahead without me.” I can make it.", "yes"],
  ["see you there", "yes"],
  ["I'll see you there", "yes"],
  ["hope to see you there", "unsure"],
  ["I'll see you", "unsure"],
  ["can make it", "yes"],
  ["can make it at seven", "yes"],
  ["I'll go Friday", "yes"],
  ["Sam can make it", "unsure"],
  ["I'll come back to you tomorrow", "unsure"],
  ["I'll go check my calendar", "unsure"],
] as const)("reads %s as %s on both the shared reader and an actual delivered probe", async (reply, answer) => {
  const w = new Mini([climber("a", "Ana Diaz"), climber("b", "Ben Ito")], { inlineJudge: simulatedReviewJudge({ exceptions: false }) });
  await w.onboard("a", "b");
  w.propose(["a", "b"]);
  expect(await w.runUntil(() => w.probed("a"))).toBe(true);
  await w.say("a", "yes");
  expect(await w.runUntil(() => w.probed("b"))).toBe(true);
  const from = w.mark();
  await w.say("b", reply);
  expect(w.log("probe_answer").filter(l => l.detail.memberId === "b").map(l => l.detail.yes)).toEqual(answer === "unsure" ? [] : [answer === "yes"]);
  expect(w.meetings).toHaveLength(answer === "yes" ? 1 : 0);
  expect(w.to("a", from).some(s => s.body.includes("Ben"))).toBe(answer === "yes");
  expect(parseReply(reply).answer).toBe(answer);
  if (answer === "unsure") {
    await w.say("b", "Yes, I'd love to go.");
    expect(w.meetings).toHaveLength(1);
  }
});

test("a booked plan survives a negated withdrawal and ends on a direct one", async () => {
  const w = new Mini([climber("a", "Ana Diaz"), climber("b", "Ben Ito")], { inlineJudge: simulatedReviewJudge({ exceptions: false }) });
  await w.onboard("a", "b");
  w.propose(["a", "b"]);
  await w.answerProbes(["a", "b"]);
  const booking = w.net.exportState().opps.find(o => o.stage === "scheduled");
  if (!booking) throw new Error("Expected the accepted probe to book a plan.");
  await w.say("b", "Yes, please don’t go ahead without me.");
  expect(w.net.opps.get(booking.id)?.stage).toBe("scheduled");
  await w.say("b", "Go ahead without me.");
  expect(w.net.opps.get(booking.id)?.stage).toBe("closed");
  expect(w.log("booked_cancelled").map(entry => entry.detail.oppId)).toEqual([booking.id]);
});
