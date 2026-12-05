import { expect, test } from "vitest";
import { DAY, HOUR } from "@thenetwork/core";
import { Mini } from "./mini.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";

async function meetAgainWorld(replyA: string, replyB?: string) {
  const w = new Mini([
    { id: "a", name: "Ana Diaz", age: 30, area: "Greenpoint", interests: ["climbing"] },
    { id: "b", name: "Ben Ito", age: 30, area: "Greenpoint", interests: ["climbing"] },
  ], { seed: 1, inlineJudge: holdEveryItem.inline, growth: false });
  await w.onboard("a", "b");
  const id = w.propose(["a", "b"], { category: "hobby", objective: "a climbing session" });
  await w.runUntil(() => w.net.reviewQueue().some(q => q.oppId === id), DAY);
  expect(w.net.decide(id, "approve", { reviewer: "staff" })).toEqual({ ok: true });
  await w.answerProbes(["a", "b"]);
  expect(w.meetings.length).toBe(1);
  const at = w.meetings[0]!.at;
  await w.run(at - HOUR - w.clock.now());
  for (const memberId of ["a", "b"]) await w.say(memberId, "I visited the library this morning.");
  await w.runUntil(() => ["a", "b"].every(memberId => w.sent.some(m => m.to === memberId && m.meta.type === "feedback_request")), DAY);
  expect(w.net.memberList().find(m => m.id === "a")?.awaiting?.kind).toBe("feedback");
  await w.say("a", replyA);
  if (replyB) await w.say("b", replyB);
  await w.run(2 * DAY);
  const state = w.net.exportState();
  return {
    id,
    feedbackA: state.feedback.find(f => f.from === "a" && f.opportunityId === id),
    feedbackB: state.feedback.find(f => f.from === "b" && f.opportunityId === id),
    repeats: state.opps.filter(o => o.origin === "second_encounter" && o.repeatFrom === id),
  };
}

test("a meet-again text naming the counterpart records repeat consent for that connection", async () => {
  const { feedbackA } = await meetAgainWorld("I'd meet Ben again.");
  expect(feedbackA?.about).toBe("b");
  expect(feedbackA?.wouldMeetAgain).toBe(true);
  expect(feedbackA?.repeatConsent).toBe(true);
});

test("a mutual named meet-again queues the repeat for that connection only", async () => {
  const { feedbackA, feedbackB, repeats } = await meetAgainWorld("It was great. I would love to meet Ben again.", "I'd meet again.");
  expect(feedbackA?.repeatConsent).toBe(true);
  expect(feedbackB?.repeatConsent).toBe(true);
  expect(repeats.length).toBe(1);
  expect(repeats[0]?.participants.slice().sort()).toEqual(["a", "b"]);
});

test("a named meet-again request answers the open feedback prompt", async () => {
  const { feedbackA } = await meetAgainWorld("I would love to meet Ben again.");
  expect(feedbackA?.about).toBe("b");
  expect(feedbackA?.repeatConsent).toBe(true);
});

test("a meet-again text naming the counterpart after again records repeat consent", async () => {
  for (const reply of ["I'd meet up again with Ben.", "I'd hang out again with Ben.", "I would love to get together again with Ben."]) {
    const { feedbackA } = await meetAgainWorld(reply);
    expect(feedbackA?.repeatConsent, reply).toBe(true);
  }
});

test("an unnamed meet-again text still records repeat consent", async () => {
  const { feedbackA } = await meetAgainWorld("I'd meet again.");
  expect(feedbackA?.repeatConsent).toBe(true);
});

test("a meet-again text naming someone else records no repeat consent for this connection", async () => {
  const { feedbackA } = await meetAgainWorld("I'd meet Sam again.");
  expect(feedbackA?.about).toBe("b");
  expect(feedbackA?.repeatConsent).not.toBe(true);
});

test("a refused meet-again text naming the counterpart records no repeat consent", async () => {
  const { feedbackA } = await meetAgainWorld("I don't want to meet Ben again.");
  expect(feedbackA?.wouldMeetAgain).toBe(false);
  expect(feedbackA?.repeatConsent).not.toBe(true);
});

test("a meet-again question naming the counterpart records no repeat consent", async () => {
  const { feedbackA } = await meetAgainWorld("I'd meet Ben again?");
  expect(feedbackA?.repeatConsent).not.toBe(true);
});

test("an unrelated negated clause does not turn a meet-again yes into a decline", async () => {
  const { feedbackA } = await meetAgainWorld("We didn't go home again until midnight. I'd meet again.");
  expect(feedbackA?.wouldMeetAgain).toBe(true);
  expect(feedbackA?.repeatConsent).not.toBe(true);
});

test("a named meet-again in a new-people request does not answer the feedback prompt", async () => {
  const { feedbackA } = await meetAgainWorld("I'd like to meet more people. I'd see Ben again.");
  expect(feedbackA).toBeUndefined();
});
