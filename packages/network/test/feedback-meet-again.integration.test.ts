import { expect, test } from "vitest";
import { DAY, HOUR } from "@thenetwork/core";
import { Mini } from "./mini.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { explicitRepeatRequest, feedbackOf, planAgainOf } from "../src/classify.ts";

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

test("feedback that declines meeting again records no would-meet-again", async () => {
  const { feedback, post } = await feedbackWorld("It was fine, but I don't want to meet again");
  expect(feedback?.wouldMeetAgain).toBe(false);
  expect(post?.again).toBe(false);
});

test.each([
  "It was fine, but no need to meet again",
  "No plans to see her again.",
  "No intention to meet again",
])("feedback that has no plans or need to meet again records no would-meet-again: %s", async reply => {
  const { feedback, post } = await feedbackWorld(reply);
  expect(feedback?.wouldMeetAgain).toBe(false);
  expect(post?.again).toBe(false);
});

test("feedback that asks to meet again still records would-meet-again", async () => {
  const { feedback, post } = await feedbackWorld("I'd meet again");
  expect(feedback?.wouldMeetAgain).toBe(true);
  expect(post?.again).toBe(true);
});

test("feedback that says the meeting was good records positive sentiment", async () => {
  const { feedback, post } = await feedbackWorld("It was good.");
  expect(feedback?.sentiment).toBe("positive");
  expect(post?.came).toBe(true);
});

test.each([
  ["खूप छान होतं", "positive"],
  ["जेवण खूप छान होतं", "neutral"],
  ["जेवण खरंच खूप छान होतं", "neutral"],
  ["संगीत आज खूप छान होतं", "neutral"],
])("records counterpart sentiment for %s", async (reply, sentiment) => {
  const { feedback } = await feedbackWorld(reply);
  expect(feedback?.sentiment).toBe(sentiment);
});

test("plain good and fun feedback reads as positive sentiment", () => {
  for (const reply of [
    "It was good.",
    "It was fun.",
    "Had fun.",
    "We had a good time.",
    "I enjoyed it.",
  ]) expect(feedbackOf(reply).sentiment, reply).toBe("positive");
  for (const reply of [
    "It was fine.",
    "It was okay.",
    "It was no good.",
    "It was not good.",
    "It was not fun.",
    "I didn't enjoy it.",
  ]) expect(feedbackOf(reply).sentiment, reply).not.toBe("positive");
});

test("feedback with a contraction about another clause still records would-meet-again", async () => {
  const { feedback, post } = await feedbackWorld("I can't make Saturday but would meet again");
  expect(feedback?.wouldMeetAgain).toBe(true);
  expect(post?.again).toBe(true);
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
    "No plans to do it again.",
    "no need to see them again",
    "no desire to see him again",
    "No intention to meet again",
    "No plans for meeting again",
    "No desire for seeing her again",
    "no intention of seeing him again",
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
    "no plans this weekend but would meet again",
    "no complaints, let's do it again",
    "no plans for the weekend but would meet again",
    "no need to rush, would meet again",
    "no need to rush so let's meet again soon",
  ]) expect(feedbackOf(reply).again, reply).toBe(true);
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

test("feedback that asks to meet again soon records repeat consent", async () => {
  const { feedback } = await feedbackWorld("I'd meet again soon");
  expect(feedback?.repeatConsent).toBe(true);
});

test("explicit repeat requests with a soon or sometime tail read as repeat requests", () => {
  for (const reply of [
    "I'd meet again soon",
    "I'd love to meet again soon",
    "I want to meet again soon",
    "let's meet again soon",
    "I'd like to see you again soon",
    "I'd love to do it again sometime",
  ]) expect(explicitRepeatRequest(reply), reply).toBe(true);
  for (const reply of [
    "I don't want to meet again soon",
    "I never want to meet again soon",
    "thanks again soon",
  ]) expect(explicitRepeatRequest(reply), reply).toBe(false);
});

// spec/meetingSettlement.md, "A feedback reply needs receipt of its exact prompt": the prompt asks
// "would you want to see them again?", so a bare yes or no is the member's feedback answer.
test.each(["Yes", "Yeah", "Definitely", "Yes please", "Yeah, definitely"])(
  "a bare yes to the feedback question records would-meet-again: %s", async reply => {
    const { feedback, post } = await feedbackWorld(reply);
    expect(feedback?.wouldMeetAgain).toBe(true);
    expect(feedback?.repeatConsent).not.toBe(true);
    expect(post?.came).toBe(true);
    expect(post?.again).toBe(true);
  });

test.each(["No", "Not really", "No thanks"])(
  "a bare no to the feedback question records feedback without would-meet-again: %s", async reply => {
    const { feedback, post } = await feedbackWorld(reply);
    expect(feedback).toBeDefined();
    expect(feedback?.wouldMeetAgain).toBe(false);
    expect(post?.came).toBe(true);
    expect(post?.again).toBe(false);
  });

test.each(["Thanks", "Got it", "Ok"])(
  "a bare acknowledgement to the feedback question records no feedback: %s", async reply => {
    const { feedback, post } = await feedbackWorld(reply);
    expect(feedback).toBeUndefined();
    expect(post).toBeUndefined();
  });

test("a standalone commitment answers the post-plan again question as yes", () => {
  for (const reply of [
    "sure",
    "Sure thing!",
    "sounds good",
    "Sounds great!",
    "sign me up",
    "Sign me up!",
    "I'm in",
    "im in",
    "I'm down",
    "love to",
    "I'd love to",
    "let's do it",
    "sure, sign me up",
    "it was great, sure",
    "we clicked, sign me up",
    "no worries, sure",
  ]) expect(planAgainOf(reply), reply).toBe("yes");
  for (const reply of [
    "not sure",
    "I'm not in",
    "sure, it was fine",
    "okay, the venue was loud",
    "that was great",
    "sign me up for a different group",
    "sure, but only with a different group",
  ]) expect(planAgainOf(reply), reply).toBe("unclear");
  for (const reply of [
    "don't sign me up",
    "sounds good, but not with them",
  ]) expect(planAgainOf(reply), reply).toBe("no");
});

test("opposition to another meeting declines both pair and group repeats", () => {
  for (const reply of [
    "I'm against meeting again", "I'm against seeing her again", "dead against doing it again",
    "I'm against it", "I’m against another meeting", "I'd meet again. Actually I'm against meeting again.",
  ]) {
    expect(feedbackOf(reply).again, reply).toBe(false);
    expect(planAgainOf(reply), reply).toBe("no");
    expect(explicitRepeatRequest(reply), reply).toBe(false);
  }
  expect(feedbackOf("I'm against the venue").again).toBe(false);
  for (const reply of [
    "I was against the venue but I'd meet again",
    "I was against the early start so I'd meet again later in the day",
    "I was against the venue, I'd meet again elsewhere",
    "I was against the venue and would meet again elsewhere",
  ]) {
    expect(feedbackOf(reply).again, reply).toBe(true);
    expect(planAgainOf(reply), reply).toBe("yes");
  }
});

test("a final refusal overrides an earlier repeat request in saved feedback", async () => {
  const { feedback, post } = await feedbackWorld("I'd meet again. Actually I'm against meeting again.");
  expect(feedback?.wouldMeetAgain).toBe(false);
  expect(feedback?.repeatConsent).not.toBe(true);
  expect(post?.again).toBe(false);
});

test("an objection to the venue leaves a separate repeat request intact", async () => {
  const { feedback, post } = await feedbackWorld("I was against the venue. I'd meet again.");
  expect(feedback?.wouldMeetAgain).toBe(true);
  expect(feedback?.repeatConsent).toBe(true);
  expect(post?.again).toBe(true);
});
