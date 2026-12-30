import { expect, test } from "vitest";
import { DAY, HOUR } from "@thenetwork/core";
import { standingIntentCommand } from "../src/standing-intents.ts";
import { Mini } from "./mini.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";

const climber = { id: "a", name: "Alice Able", age: 30, interests: ["climbing"] };
const belayer = { id: "b", name: "Boris Bell", age: 32, interests: ["climbing"], skills: ["climbing_belay"], shareable: true };

function command(x: Mini, text: string, causeId: string) {
  const parsed = standingIntentCommand(text);
  expect(parsed).toBeDefined();
  return x.net.manageStandingIntents("a", parsed!, true, causeId);
}

function profileText(x: Mini, id: string, body: string) {
  return x.net.onInbound({ id, memberId: "a", source: "mcp", channel: "sms", ts: x.clock.now(), body });
}

test("a paused want stays paused when profile text or the member's own ask names it again", async () => {
  for (const seed of [1, 2, 3]) {
    const x = new Mini([climber, belayer], { seed, inlineJudge: holdEveryItem.inline, onboardingRequests: false });
    await x.onboard("a", "b");
    await x.say("a", "Find me a climbing partner.");
    await x.net.tick(x.clock.now());
    const requests = x.net.exportState().requests.length;
    expect(x.net.reviewQueue()).toHaveLength(1);
    expect(command(x, "what am I looking for", "list-1").kind).toBe("reply");
    expect(command(x, "pause 1", "pause-1")).toEqual({ kind: "reply", body: "Paused: “find a regular climbing partner”. No new searches for it. Reply UNDO to turn it back on." });
    expect(x.net.reviewQueue()).toHaveLength(0);

    await profileText(x, "profile-again", "I want a climbing partner.");
    expect(x.net.exportState().requests).toHaveLength(requests);
    expect(x.net.reviewQueue()).toHaveLength(0);
    expect(x.net.standingView("a").entries.map(e => e.status)).toEqual(["paused"]);

    const before = x.sent.length;
    await x.say("a", "Find me a climbing partner.");
    expect(x.net.exportState().requests).toHaveLength(requests);
    expect(x.net.reviewQueue()).toHaveLength(0);
    expect(x.sent.slice(before).filter(s => s.to === "a").map(s => s.body)).toEqual([
      "“find a regular climbing partner” is paused, so I'm not looking for it now. Say “what am I looking for” to see your list and turn it back on.",
    ]);

    await x.run(2 * DAY);
    expect(x.sent.some(s => s.meta.type === "probe")).toBe(false);
    expect(x.net.standingView("a").entries.map(e => e.status)).toEqual(["paused"]);
  }
});

test("profile text does not bring back a closed request that has no desire, and the member's own ask does", async () => {
  for (const seed of [1, 2, 3]) {
    const x = new Mini([climber], { seed, inlineJudge: holdEveryItem.inline, onboardingRequests: false });
    await x.onboard("a");
    await x.say("a", "Find me someone who loves birdwatching.");
    const closed = x.net.exportState().requests.at(-1)!;
    expect(closed.desireId).toBeUndefined();
    expect(command(x, "what am I looking for", "list-1").kind).toBe("reply");
    const close = command(x, "close 1", "close-1");
    expect(close.kind === "reply" && close.body.startsWith("Closed: ")).toBe(true);
    const requests = x.net.exportState().requests.length;

    await profileText(x, "profile-replay", "Find me someone who loves birdwatching.");
    expect(x.net.exportState().requests).toHaveLength(requests);
    expect(x.net.standingView("a").checkWithPerson.map(c => c.reason)).toEqual(["ended_recently"]);
    expect(x.net.standingView("a").entries).toHaveLength(0);

    await x.say("a", "Find me someone who loves birdwatching.");
    const reopened = x.net.exportState().requests.at(-1)!;
    expect(x.net.exportState().requests).toHaveLength(requests + 1);
    expect(reopened.id).not.toBe(closed.id);
    expect(reopened.withdrawn ?? false).toBe(false);
  }
});

test("the later close of an introduction that a pause kept tells the paused member nothing", async () => {
  for (const seed of [1, 2, 3]) {
    const x = new Mini([climber, belayer], { seed, inlineJudge: holdEveryItem.inline, onboardingRequests: false });
    await x.onboard("a", "b");
    await x.say("a", "Find me a climbing partner.");
    const request = x.net.exportState().requests.at(-1)!;
    const oppId = request.oppId!;
    await x.net.tick(x.clock.now());
    expect(x.net.review(oppId, "approve", { reviewer: "sim_staff" })).toBe(true);
    expect(await x.runUntil(() => x.probed("a"))).toBe(true);
    await x.say("a", "Yes, that works for me.");
    expect(await x.runUntil(() => x.probed("b"))).toBe(true);
    expect(command(x, "what am I looking for", "list-1").kind).toBe("reply");
    expect(command(x, "pause 1", "pause-1")).toEqual({ kind: "reply", body:
      "Paused: “find a regular climbing partner”. No new searches for it. Reply UNDO to turn it back on. An introduction already in progress continues. Reply CLOSE to close that too." });
    const pausedAt = x.mark();
    await x.say("b", "No, thanks.");
    await x.run(2 * HOUR);
    expect(x.net.exportState().opps.find(o => o.id === oppId)!.stage).toBe("closed");
    expect(x.sent.slice(pausedAt).filter(s => s.to === "a")).toEqual([]);
    const after = x.net.exportState().requests.find(r => r.id === request.id)!;
    expect(after).toMatchObject({ withdrawn: true, closed: true, outcome: "none" });
  }
});

test("CLOSE to a pause text that named no introduction asks first when an introduction started later", async () => {
  for (const seed of [1, 2, 3]) {
    const x = new Mini([climber, belayer], { seed, inlineJudge: holdEveryItem.inline, onboardingRequests: false });
    await x.onboard("a", "b");
    await x.say("a", "Find me a climbing partner.");
    const oppId = x.net.exportState().requests.at(-1)!.oppId!;
    await x.net.tick(x.clock.now());
    expect(x.net.review(oppId, "approve", { reviewer: "sim_staff" })).toBe(true);
    expect(await x.runUntil(() => x.probed("a"))).toBe(true);
    expect(command(x, "what am I looking for", "list-1").kind).toBe("reply");
    expect(command(x, "pause 1", "pause-1")).toEqual({ kind: "reply", body: "Paused: “find a regular climbing partner”. No new searches for it. Reply UNDO to turn it back on." });
    await x.say("a", "Yes, that works for me.");
    expect(await x.runUntil(() => x.probed("b"))).toBe(true);
    expect(command(x, "CLOSE", "close-reply")).toEqual({ kind: "reply", body:
      "“find a regular climbing partner” is paused: no new searches. An introduction for it is already in progress. Reply CLOSE to close it and that introduction, or KEEP to turn the search back on." });
    expect(x.net.exportState().opps.find(o => o.id === oppId)!.stage).toBe("probing");
  }
});

test("polite standing commands manage the request they name and reject questions", async () => {
  const x = new Mini([climber, belayer], { inlineJudge: holdEveryItem.inline, onboardingRequests: false });
  await x.onboard("a", "b");
  await x.say("a", "Find me a climbing partner.");
  const request = x.net.exportState().requests.at(-1)!;
  const oppId = request.oppId!;
  await x.net.tick(x.clock.now());
  expect(x.net.review(oppId, "approve", { reviewer: "sim_staff" })).toBe(true);
  expect(await x.runUntil(() => x.probed("a"))).toBe(true);
  await x.say("a", "Yes, that works for me.");
  expect(await x.runUntil(() => x.probed("b"))).toBe(true);
  await x.until(22);
  await x.say("b", "No, thanks.");
  expect(x.net.exportState().opps.find(o => o.id === oppId)!.stage).toBe("closed");

  expect(command(x, "what am I looking for please?", "list-1").kind).toBe("reply");
  expect(command(x, "pause 1 please", "pause-1").kind).toBe("reply");
  expect(x.net.exportState().requests.find(r => r.id === request.id)!).toMatchObject({ withdrawn: true, closed: true });

  expect(standingIntentCommand("please pause 1")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 1 } });
  expect(standingIntentCommand("resume 1, thanks")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 1 } });
  expect(standingIntentCommand("close 1 thank you")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
  expect(standingIntentCommand("undo please")).toEqual({ kind: "UndoIntent" });
  expect(standingIntentCommand("keep please")).toEqual({ kind: "KeepIntent", target: { kind: "pending" } });
  expect(standingIntentCommand("thanks, pause 1")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 1 } });
  expect(standingIntentCommand("thank you, close 1")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
  expect(standingIntentCommand("thanks so much, resume 1")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 1 } });
  expect(standingIntentCommand("list my intents 2, thanks")).toEqual({ kind: "ListIntents", page: 2 });
  expect(standingIntentCommand("please list my intents")).toEqual({ kind: "ListIntents", page: 1 });
  expect(standingIntentCommand("pause 100")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 100 } });
  expect(standingIntentCommand("close 103")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 103 } });
  expect(standingIntentCommand("pause 1000")).toBeUndefined();
  for (const text of [
    "thanks",
    "please",
    "she said pause 1 please",
    "pause please",
    "pause 1 please?",
    "close 1 please?",
    "please close 1?",
    "undo please?",
    "keep please?",
  ]) {
    expect(standingIntentCommand(text), text).toBeUndefined();
  }
});

test("resuming by list number clears the open close question", async () => {
  const x = new Mini([climber, belayer], { inlineJudge: holdEveryItem.inline, onboardingRequests: false });
  await x.onboard("a", "b");
  await x.say("a", "Find me a climbing partner.");
  const oppId = x.net.exportState().requests.at(-1)!.oppId!;
  await x.net.tick(x.clock.now());
  expect(x.net.review(oppId, "approve", { reviewer: "sim_staff" })).toBe(true);
  expect(await x.runUntil(() => x.probed("a"))).toBe(true);
  await x.say("a", "Yes, that works for me.");
  expect(await x.runUntil(() => x.probed("b"))).toBe(true);

  expect(command(x, "what am I looking for", "list-1").kind).toBe("reply");
  const ask = command(x, "close 1", "close-1");
  expect(ask.kind === "reply" && ask.body).toContain("Reply CLOSE to close it and that introduction, or KEEP");
  expect(x.net.standingView("a").entries.map(e => e.status)).toEqual(["waiting_on_you"]);

  expect(command(x, "what am I looking for", "list-2").kind).toBe("reply");
  expect(command(x, "resume 1", "resume-1")).toEqual({ kind: "reply", body: "Back on: “find a regular climbing partner”." });
  expect(x.net.standingView("a").entries.map(e => e.status)).toEqual(["active"]);

  expect(command(x, "CLOSE", "close-bare")).toEqual({ kind: "pass" });
  expect(x.net.exportState().opps.find(o => o.id === oppId)!.stage).toBe("probing");
  expect(x.net.standingView("a").entries.map(e => e.status)).toEqual(["active"]);
});

test("resuming by list number keeps an open question about another want", async () => {
  const x = new Mini([climber], { inlineJudge: holdEveryItem.inline, onboardingRequests: false });
  await x.onboard("a");
  await x.say("a", "Find me a climbing partner.");
  await x.net.tick(x.clock.now());

  expect(command(x, "what am I looking for", "list-1").kind).toBe("reply");
  expect(command(x, "pause 1", "pause-1").kind).toBe("reply");
  const state = x.net.exportState();
  state.members.find(m => m.id === "a")!.standingPending = { kind: "RenewalAsked", keys: ["stored:another-want"], at: x.clock.now() };
  x.net.importState(state);

  expect(command(x, "what am I looking for", "list-2").kind).toBe("reply");
  expect(command(x, "resume 1", "resume-1").kind).toBe("reply");
  expect(x.net.exportState().members.find(m => m.id === "a")!.standingPending).toEqual({
    kind: "RenewalAsked",
    keys: ["stored:another-want"],
    at: x.clock.now(),
  });
});

test("the close reply reads the pronoun forms the standing copy itself uses", () => {
  for (const text of ["close it", "close that", "close it please", "please close it", "close that please", "close it."]) {
    expect(standingIntentCommand(text), text).toEqual({ kind: "CloseIntent", target: { kind: "pending" } });
  }
  for (const text of ["close them", "close this", "close the meeting", "don't close it", "close it?"]) {
    expect(standingIntentCommand(text), text).toBeUndefined();
  }
});

test("an invalid standing-intent page keeps the previously shown list numbering (spec/standingIntentManagement.md)", async () => {
  const x = new Mini([climber], { inlineJudge: holdEveryItem.inline, onboardingRequests: false });
  await x.onboard("a");
  await x.say("a", "Find me a climbing partner.");
  expect(command(x, "list intents", "list-valid").kind).toBe("reply");

  x.clock.advance(1_000);
  await x.say("a", "Find me a running partner.");
  const invalidPage = command(x, "list intents 2", "list-oob");
  expect(invalidPage.kind === "reply" && invalidPage.body).toContain("1 page");

  expect(command(x, "PAUSE 1", "pause-1").kind).toBe("reply");
  const entries = x.net.standingView("a").entries;
  expect(entries).toHaveLength(2);
  expect(entries.find(e => e.summary.includes("climbing"))?.status).toBe("paused");
  expect(entries.find(e => !e.summary.includes("climbing"))?.status).toBe("active");
});

test("an out-of-range page request alone does not establish list numbering", async () => {
  const x = new Mini([climber], { inlineJudge: holdEveryItem.inline, onboardingRequests: false });
  await x.onboard("a");
  await x.say("a", "Find me a climbing partner.");
  const invalidPage = command(x, "list intents 2", "list-oob-only");
  expect(invalidPage.kind === "reply" && invalidPage.body).toContain("1 page");

  const pauseRes = command(x, "PAUSE 1", "pause-unlisted");
  expect(pauseRes.kind === "reply" && pauseRes.body).toContain("what am I looking for");
  expect(x.net.standingView("a").entries.map(e => e.status)).toEqual(["active"]);
});
