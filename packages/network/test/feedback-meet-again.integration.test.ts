import { expect, test } from "vitest";
import { DAY, HOUR } from "@thenetwork/core";
import { Mini } from "./mini.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { feedbackOf, planAgainOf } from "../src/classify.ts";

async function feedbackWorld(reply: string) {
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
  for (const id of ["a", "b"]) await w.say(id, "I visited the library this morning.");
  await w.runUntil(() => w.sent.some(m => m.to === "a" && m.meta.type === "feedback_request"), DAY);
  expect(w.net.memberList().find(m => m.id === "a")?.awaiting?.kind).toBe("feedback");
  await w.say("a", reply);
  const state = w.net.exportState();
  return {
    feedback: state.feedback.find(f => f.from === "a" && f.opportunityId === id),
    post: state.opps.find(o => o.id === id)?.post?.a,
  };
}

test("feedback that declines meeting again records no would-meet-again and no worthwhile", async () => {
  const { feedback, post } = await feedbackWorld("It was fine, but I don't want to meet again");
  expect(feedback?.wouldMeetAgain).toBe(false);
  expect(post?.worthwhile).not.toBe(true);
});

test("feedback that asks to meet again still records would-meet-again", async () => {
  const { feedback, post } = await feedbackWorld("I'd meet again");
  expect(feedback?.wouldMeetAgain).toBe(true);
  expect(post?.worthwhile).toBe(true);
});

test("feedback that says the meeting was good records positive sentiment and worthwhile", async () => {
  const { feedback, post } = await feedbackWorld("It was good.");
  expect(feedback?.sentiment).toBe("positive");
  expect(post?.worthwhile).toBe(true);
});

test("plain good and fun feedback reads as positive sentiment", () => {
  for (const reply of [
    "It was good.",
    "It was fun.",
    "Had fun.",
    "We had a good time.",
    "I enjoyed it.",
    "It was a good time.",
    "We had a fun time.",
    "It was a fun time.",
    "Such a good time.",
    "Really good time.",
    "We had good times.",
  ]) expect(feedbackOf(reply).sentiment, reply).toBe("positive");
  for (const reply of [
    "It was fine.",
    "It was okay.",
    "It was no good.",
    "It was not good.",
    "It was not fun.",
    "I didn't enjoy it.",
    "It was not a good time.",
    "We did not have a good time.",
    "Not a fun time.",
    "Wasn't a good time.",
    "Didn't have a good time.",
  ]) expect(feedbackOf(reply).sentiment, reply).not.toBe("positive");
});

test("negated good/fun time feedback reads as negative, not positive", () => {
  for (const reply of [
    "It was not a good time.",
    "We did not have a good time.",
    "Not a fun time.",
    "Wasn't a good time.",
    "Didn't have a good time.",
    "Not a great time.",
    "It was not really a good time.",
    "Not quite a good time.",
    "Wasn't exactly a fun time.",
  ]) expect(feedbackOf(reply).sentiment, reply).toBe("negative");
});

test("feedback with a contraction about another clause still records would-meet-again", async () => {
  const { feedback, post } = await feedbackWorld("I can't make Saturday but would meet again");
  expect(feedback?.wouldMeetAgain).toBe(true);
  expect(post?.worthwhile).toBe(true);
});

test("gratitude alone does not record a meet-again yes", () => {
  for (const reply of [
    "thanks again",
    "thank you again",
    "great time, thanks again",
    "thanks so much again",
  ]) {
    expect(feedbackOf(reply).again, reply).toBe(false);
    expect(planAgainOf(reply), reply).toBe("unclear");
  }
  for (const reply of [
    "thanks again, count me in",
    "yes, thanks again",
    "again",
    "do it again",
  ]) {
    expect(feedbackOf(reply).again, reply).toBe(true);
    expect(planAgainOf(reply), reply).toBe("yes");
  }
});

test("contracted declines of meeting again read as no and contracted yes answers read as yes", () => {
  for (const reply of [
    "It was fine, but I don't want to meet again",
    "I didn't want to meet again",
    "I can't see myself meeting again",
    "I cannot see myself meeting again",
    "I have no interest in meeting again",
    "I don't feel like I want to meet again",
    "I don't want to see him again",
    "I don't think I'll go again",
    "don't think we'd click again",
    "don't text me again",
    "I can't ever meet again",
    "I didn't really feel like meeting again",
    "no interest in seeing her again",
  ]) expect(feedbackOf(reply).again, reply).toBe(false);
  for (const reply of [
    "cannot wait to meet again",
    "can't hardly wait to meet again",
    "can't  wait to meet again",
    "I didn't mind, would meet again",
    "don't mind meeting again",
    "can't believe how well it went, let's do it again",
    "I can't make Saturday but would meet again",
    "didn't want it to end, let's meet again",
    "I didn't expect much but would meet again",
    "why don't we meet again",
    "I don't want to wait to meet again",
    "don't want to wait long to meet again",
    "don't want it to end so let's meet again",
    "didn't want to leave and want to meet again",
    "I didn't think I'd like it so much and want to meet again",
    "I didn't think we'd click and now I want to go again",
    "can't do Saturday and would go again",
    "can't meet Saturday though would meet again",
    "don't do this often and I'd meet again",
    "I don't see any reason we shouldn't meet again",
    "I don't think I'd say no to meeting again",
    "I don't think so but would meet again",
    "I don't want to miss the chance to meet again",
    "I don't think we should wait to meet again",
    "I don't think twice about meeting again",
    "I don't think there's anyone I'd rather meet again",
    "I don't think I've ever wanted to meet someone again this much",
    "I don't see a problem with meeting again",
    "I don't see why we can't meet again",
    "I don't plan on saying no if we meet again",
    "didn't want the night to end we should meet again",
  ]) expect(feedbackOf(reply).again, reply).toBe(true);
});

test("a good/fun time that talks about scheduling does not move the sentiment", () => {
  for (const reply of [
    "honestly not a good time for me right now, but she was great",
    "it's not exactly a good time to talk, but we clicked",
    "not quite a good time for a call, she was great",
    "had a good time? not really",
    "we had a good time for dancing",
  ]) expect(feedbackOf(reply).sentiment, reply).toBe("positive");
  for (const reply of [
    "now's not a good time",
    "not a good time to talk",
    "it wasn't a good time for me to go, but she was lovely",
    "is now a good time?",
    "what's a good time for you next week?",
    "not really a good time for me to chat right now, she was lovely though",
    "not a good time for me this week but I'd see her again",
    "good time to meet again?",
    "a good time was had by none",
    "is this a good time?",
    "was it a good time?",
  ]) expect(feedbackOf(reply).sentiment, reply).toBe("neutral");
});

test("a timing phrase that names why the meeting was bad still reads negative", () => {
  for (const reply of [
    "not a good time for me because she was rude",
    "it was not a good time for me as she was rude and late",
    "never a good time for me when someone is that rude",
    "a good time for awkward small talk, she was boring, but I'd meet again",
  ]) {
    expect(feedbackOf(reply).sentiment, reply).toBe("negative");
    expect(feedbackOf(reply).again, reply).toBe(false);
  }
});

test("a timing phrase that names why the meeting was bad still reads negative for any reason develop knows", () => {
  for (const reply of [
    "not a good time for me because we didn't click",
    "not a good time for me because we had nothing in common",
    "it was not a good time for me since there was no chemistry",
    "not a good time for me because she was not that nice",
    "never a good time for me when she isn't fun at all",
    "a good time for me to learn we had nothing in common",
    "it was a good time for me to realize she's not my type",
  ]) {
    expect(feedbackOf(reply).sentiment, reply).toBe("negative");
    expect(feedbackOf(reply).again, reply).toBe(false);
  }
  // A negated reason is not a reason: develop reads it neutral.
  expect(
    feedbackOf("not a good time for me because she was not rude, just shy").sentiment,
  ).toBe("neutral");
});

test("negated bare negatives do not read as negative feedback", () => {
  for (const reply of [
    "It wasn't awkward at all. I would meet again.",
    "It wasn't awkward at all, would meet again",
    "It was never awkward. I'd meet again.",
    "He wasn't rude at all. Would meet again.",
    "It wasn't terrible. Let's meet again.",
  ]) {
    expect(feedbackOf(reply).sentiment, reply).not.toBe("negative");
    expect(feedbackOf(reply).again, reply).toBe(true);
  }
  for (const reply of [
    "It wasn't great",
    "It was awkward",
    "It was super awkward",
    "No chemistry",
    "Not much in common",
    "It wasn't awkward but he was rude. Would meet again.",
  ]) {
    expect(feedbackOf(reply).sentiment, reply).toBe("negative");
    expect(feedbackOf(reply).again, reply).toBe(false);
  }
});
