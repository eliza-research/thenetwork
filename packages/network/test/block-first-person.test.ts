import { describe, expect, test } from "vitest";
import { classify } from "../src/classify.ts";
import { copy } from "../src/copy.ts";
import { Mini } from "./mini.ts";

const climber = (id: string, name: string) => ({ id, name, age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], skills: ["belaying"], wants: [{ objective: "find a regular climbing partner", category: "hobby" as const }] });

async function bookedPair() {
  const w = new Mini([climber("a", "Ana Diaz"), climber("b", "Ben Ito")]);
  await w.onboard("a", "b");
  const id = w.propose(["a", "b"]);
  await w.answerProbes(["a", "b"]);
  const opp = () => w.net.exportState().opps.find(o => o.id === id);
  expect(opp()?.stage).toBe("scheduled");
  return { w, opp };
}

async function bookedGroup() {
  const w = new Mini([climber("m", "Max Reed"), climber("s", "Sam Ortiz"), climber("a", "Ana Diaz"), climber("j", "Jordan Lee")]);
  await w.onboard("m", "s", "a", "j");
  const id = w.propose(["m", "s", "a"]);
  await w.answerProbes(["m", "s", "a"]);
  const opp = () => w.net.exportState().opps.find(o => o.id === id);
  expect(opp()?.stage).toBe("scheduled");
  return { w, opp };
}

describe("first-person block requests", () => {
  test("'I want to block him' blocks the booked counterpart and calls the meeting off", async () => {
    const { w, opp } = await bookedPair();
    const from = w.mark();
    await w.say("a", "I want to block him");
    expect(w.net.exportState().blocks).toEqual(["a|b"]);
    expect(opp()?.stage).toBe("closed");
    expect(w.to("a", from).map(s => s.body)).toEqual([copy.blocked]);
    expect(w.to("b", from).map(s => s.body)).toEqual([copy.declinedQuiet]);
  });

  test("'I need to block Ben Ito' blocks by name", async () => {
    const { w, opp } = await bookedPair();
    await w.say("a", "I need to block Ben Ito");
    expect(w.net.exportState().blocks).toEqual(["a|b"]);
    expect(opp()?.stage).toBe("closed");
  });

  test("'I want to block my date' uses the counterpart chooser", async () => {
    const { w, opp } = await bookedPair();
    await w.say("a", "I want to block my date");
    expect(w.net.exportState().blocks).toEqual(["a|b"]);
    expect(opp()?.stage).toBe("closed");
  });

  test("'I'd like to block Sam' blocks Sam and nobody else", async () => {
    const { w } = await bookedGroup();
    await w.say("m", "I'd like to block Sam");
    expect(w.net.exportState().blocks).toEqual(["m|s"]);
    expect(w.net.safetyReports()).toEqual([]);
  });

  test("conditional and non-person first-person forms do not block", async () => {
    const { w, opp } = await bookedPair();
    for (const text of ["I want to block him if he texts again", "I want to block out Saturday"]) {
      await w.say("a", text);
      expect(w.net.exportState().blocks).toEqual([]);
      expect(opp()?.stage).toBe("scheduled");
    }
    await w.say("a", "I don't want to block him");
    expect(w.net.exportState().blocks).toEqual([]);
  });

  test.each([
    "I want to block Saturday for Sam",
    "I'd like to block lunch with Sam on Friday",
    "I need to block an hour with Ana",
    "I'd like to report some feedback about Sam's plan",
    "I need to block Sam's time on Friday",
    "I need to block Sam's birthday on my calendar",
    "I want to block next Friday for Sam",
    "I need to block early Saturday for Sam",
    "I'd like to block half an hour with Sam",
    "I want to block next week for Ana",
    "I want to block late Friday for drinks with Sam",
    "I need to block spam texts",
    "I want to block notifications",
    "I need to block next weekend for Ana and me",
    "I want to block March 5 for Sam",
    "I need to block Oct 17 for Ana",
    "i want to block march 5 for sam",
    "i need to block spam texts",
    "i want to block notifications",
  ])("a non-person first-person object blocks and reports nobody: %s", async text => {
    const { w, opp } = await bookedGroup();
    const from = w.mark();
    await w.say("m", text);
    expect(w.net.exportState().blocks).toEqual([]);
    expect(w.net.safetyReports()).toEqual([]);
    expect(opp()?.stage).toBe("scheduled");
    const replies = w.to("m", from).map(s => s.body);
    expect(replies).not.toContain(copy.blocked);
    expect(replies).not.toContain(copy.blockUnmatched);
    expect(replies).not.toContain(copy.reportUnmatched());
  });

  test.each([
    "I want to block Jordan, Sam is fine",
    "I'd like to block Jordan, not Sam",
    "I want to block Jordan, but not Sam",
    "I want to block Jordan instead of Sam",
    "I'd like to block Jordan rather than Sam",
    "I want to block Jordan though Sam is fine",
    "I want to block Jordan (Sam is fine)",
    "I need to block Jordan and keep Sam",
    "I want to block Jordan—Sam is fine",
    "I want to block Jordan Sam is fine",
    "I want to block Jordan Sam is my friend",
    "I want to block Jordan Sam seems fine",
    "I want to block Jordan Sam can stay",
    "I want to block Jordan Sam has been great",
    "I want to block Jordan Sam stays",
    "I want to block Jordan Sam will stay",
    "I need to block Jordan Sam isn't the problem",
    "I want to block Jordan Sam and Ana are fine",
    "I want to block Jordan Sam I like",
  ])("a name in a later clause is not the target: %s", async text => {
    const { w, opp } = await bookedGroup();
    const from = w.mark();
    await w.say("m", text);
    expect(w.net.exportState().blocks).toEqual(["j|m"]);
    expect(w.net.safetyReports()).toEqual([]);
    expect(opp()?.stage).toBe("scheduled");
    expect(w.to("m", from).map(s => s.body)).toEqual([copy.blockUnmatched]);
  });

  test("a possessive after a second name blocks nobody", async () => {
    const { w, opp } = await bookedGroup();
    const from = w.mark();
    await w.say("m", "I want to block Jordan Sam's fine");
    expect(w.net.exportState().blocks).toEqual([]);
    expect(w.net.safetyReports()).toEqual([]);
    expect(opp()?.stage).toBe("scheduled");
    const replies = w.to("m", from).map(s => s.body);
    expect(replies).not.toContain(copy.blocked);
    expect(replies).not.toContain(copy.blockUnmatched);
    expect(replies).not.toContain(copy.reportUnmatched());
  });

  test("a quoted name blocks that counterpart", async () => {
    const { w, opp } = await bookedGroup();
    await w.say("m", "I need to block \"Sam\"");
    expect(w.net.exportState().blocks).toEqual(["m|s"]);
    expect(w.net.safetyReports()).toEqual([]);
    expect(opp()?.stage).toBe("closed");
  });

  test.each([
    "I want to block Sam for being rude",
    "I'd like to block Sam Lee",
    "i want to block sam",
    "i need to block sam ortiz",
    "i want to block sam for being rude",
    "I want to block Sam Lee is rude",
    "I want to block Sam is that possible",
  ])("a named counterpart with a reason or a full name blocks: %s", async text => {
    const { w, opp } = await bookedGroup();
    await w.say("m", text);
    expect(w.net.exportState().blocks).toEqual(["m|s"]);
    expect(w.net.safetyReports()).toEqual([]);
    expect(opp()?.stage).toBe("closed");
  });

  test("a full name followed by a reason keeps the surname when two counterparts share a first name", async () => {
    const w = new Mini([climber("m", "Max Reed"), climber("s1", "Sam Lee"), climber("s2", "Sam Park")]);
    await w.onboard("m", "s1", "s2");
    const id = w.propose(["m", "s1", "s2"]);
    await w.answerProbes(["m", "s1", "s2"]);
    await w.say("m", "I want to block Sam Lee for being rude");
    expect(w.net.exportState().blocks).toEqual(["m|s1"]);
    expect(w.net.safetyReports()).toEqual([]);
    expect(w.net.exportState().opps.find(o => o.id === id)?.stage).toBe("closed");
  });

  test("lowercase later-clause phrasing keeps only the first named target", async () => {
    const { w, opp } = await bookedGroup();
    const from = w.mark();
    await w.say("m", "i want to block jordan instead of sam");
    expect(w.net.exportState().blocks).toEqual(["j|m"]);
    expect(w.net.safetyReports()).toEqual([]);
    expect(opp()?.stage).toBe("scheduled");
    expect(w.to("m", from).map(s => s.body)).toEqual([copy.blockUnmatched]);
  });

  test("'block that guy' blocks the booked counterpart and calls the meeting off", async () => {
    const { w, opp } = await bookedPair();
    const from = w.mark();
    await w.say("a", "block that guy");
    expect(w.net.exportState().blocks).toEqual(["a|b"]);
    expect(opp()?.stage).toBe("closed");
    expect(w.to("a", from).map(s => s.body)).toEqual([copy.blocked]);
    expect(w.to("b", from).map(s => s.body)).toEqual([copy.declinedQuiet]);
  });

  test("'can you block that guy?' blocks the booked counterpart", async () => {
    const { w, opp } = await bookedPair();
    await w.say("a", "can you block that guy?");
    expect(w.net.exportState().blocks).toEqual(["a|b"]);
    expect(opp()?.stage).toBe("closed");
  });

  test("conditional and non-person determiner forms do not block", async () => {
    const { w, opp } = await bookedPair();
    await w.say("a", "if he texts again, block that guy");
    await w.say("a", "block the meeting");
    expect(w.net.exportState().blocks).toEqual([]);
    expect(opp()?.stage).toBe("scheduled");
  });

  test("'report that guy' reports the booked counterpart and calls the meeting off", async () => {
    const { w, opp } = await bookedPair();
    const from = w.mark();
    await w.say("a", "report that guy");
    expect(w.net.safetyReports().map(r => [r.reporterId, r.subjectId])).toEqual([["a", "b"]]);
    expect(w.net.exportState().blocks).toEqual(["a|b"]);
    expect(opp()?.stage).toBe("closed");
    expect(w.to("a", from).map(s => s.body)).toEqual([copy.reported()]);
    expect(w.to("b", from).map(s => s.body)).toEqual([copy.declinedQuiet]);
  });

  test("'can you report that guy?' reports the booked counterpart", async () => {
    const { w, opp } = await bookedPair();
    await w.say("a", "can you report that guy?");
    expect(w.net.safetyReports().map(r => [r.reporterId, r.subjectId])).toEqual([["a", "b"]]);
    expect(opp()?.stage).toBe("closed");
  });

  test("'I want to report that guy' reports the booked counterpart", async () => {
    const { w, opp } = await bookedPair();
    await w.say("a", "I want to report that guy");
    expect(w.net.safetyReports().map(r => [r.reporterId, r.subjectId])).toEqual([["a", "b"]]);
    expect(opp()?.stage).toBe("closed");
  });

  test.each([
    ["block my date pls", false],
    ["block my match thx", false],
    ["block my date thanks", false],
    ["can you block my match ty", false],
    ["report my date thank you", true],
    ["block that guy pls", false],
    ["block the person thx", false],
    ["Report that guy thanks!", true],
    ["can you block the person ty", false],
    ["report this woman thank you", true],
    ["block my date thanks so much", false],
    ["block my match thank you very much", false],
    ["report my date thanks a lot!", true],
    ["report that guy thank you so much", true],
    ["block the person thx so much", false],
    ["block that guy thanks a lot", false],
    ["report this person thank you very much", true],
  ])("a counterpart reference with a courtesy tail acts on the booked counterpart: %s", async (text, reported) => {
    const { w, opp } = await bookedPair();
    await w.say("a", text);
    expect(w.net.exportState().blocks).toEqual(["a|b"]);
    expect(w.net.safetyReports().map(r => [r.reporterId, r.subjectId])).toEqual(reported ? [["a", "b"]] : []);
    expect(opp()?.stage).toBe("closed");
  });

  test.each([
    "block my date tomorrow thanks",
    "if he texts again, block my date thanks",
    "block the meeting thanks",
    "report the meeting pls",
    "block my date tomorrow thanks so much",
    "if he texts again, report that guy thank you so much",
    "block the meeting thanks a lot",
    "report the bug thank you very much",
  ])(
    "a delayed, conditional or non-person courtesy form acts on nobody: %s", async text => {
      const { w, opp } = await bookedPair();
      await w.say("a", text);
      expect(w.net.exportState().blocks).toEqual([]);
      expect(w.net.safetyReports()).toEqual([]);
      expect(opp()?.stage).toBe("scheduled");
    });

  test("'Don't set me up with them again' blocks the booked counterpart and calls the meeting off", async () => {
    const { w, opp } = await bookedPair();
    const from = w.mark();
    await w.say("a", "Don't set me up with them again");
    expect(w.net.exportState().blocks).toEqual(["a|b"]);
    expect(opp()?.stage).toBe("closed");
    expect(w.to("a", from).map(s => s.body)).toEqual([copy.blocked]);
    expect(w.to("b", from).map(s => s.body)).toEqual([copy.declinedQuiet]);
  });

  test.each([
    "Do not set me up with him again",
    "Never set me up with her again",
    "Don't introduce me to them again",
    "Please don't introduce me to this person again",
    "Don't set me up with Ben again",
    "Don't set me up with them anymore",
    "Don't introduce me to them, please",
    "Never introduce me to her again",
  ])("a direct no-match request with a matchmaking verb blocks the booked counterpart: %s", async text => {
    const { w, opp } = await bookedPair();
    await w.say("a", text);
    expect(w.net.exportState().blocks).toEqual(["a|b"]);
    expect(opp()?.stage).toBe("closed");
  });

  test.each([
    "Don't set me up with anyone again",
    "Don't set me up with anyone, please",
    "Don't introduce me to anyone again",
    "Don't introduce me to everyone",
    "If he texts again, don't set me up with them again",
    "Don't set me up with them again tomorrow",
    "He said don't set me up with them again",
    "Never introduce me to them again if he apologizes",
  ])("a generic, conditional, delayed or quoted no-match setup form blocks nobody: %s", async text => {
    const { w, opp } = await bookedPair();
    await w.say("a", text);
    expect(w.net.exportState().blocks).toEqual([]);
    expect(opp()?.stage).toBe("scheduled");
  });

  test.each([
    "Don't put me with them again",
    "Never put me with her again",
    "Please don't put me with them again",
    "Stop matching me with them",
    "Stop matching me with them again",
    "I don't want to be matched with them again",
    "Don't ever match me with them again",
  ])("a direct no-match request with a follow-up matchmaking verb blocks the booked counterpart: %s", async text => {
    const { w, opp } = await bookedPair();
    await w.say("a", text);
    expect(w.net.exportState().blocks).toEqual(["a|b"]);
    expect(opp()?.stage).toBe("closed");
  });

  test.each([
    "Don't put me with anyone again",
    "Stop matching me with everyone",
    "Don't ever match me with anyone again",
    "If he texts again, don't put me with them again",
    "Don't put me with them again tomorrow",
    "He said don't put me with them again",
  ])("a generic, conditional, delayed or quoted no-match follow-up form blocks nobody: %s", async text => {
    const { w, opp } = await bookedPair();
    await w.say("a", text);
    expect(w.net.exportState().blocks).toEqual([]);
    expect(opp()?.stage).toBe("scheduled");
  });

  test.each([
    "I don't want to be matched with anyone again",
    "I don't want to be matched with them again tomorrow",
  ])("an unwillingness phrasing with a generic or delayed target records no block: %s", async text => {
    const { w } = await bookedPair();
    await w.say("a", text);
    expect(w.net.exportState().blocks).toEqual([]);
  });

  test("conditional and non-person determiner report forms do not report", async () => {
    const { w, opp } = await bookedPair();
    await w.say("a", "if he texts again, report that guy");
    await w.say("a", "report the meeting");
    await w.say("a", "report that guy tomorrow");
    expect(w.net.safetyReports()).toEqual([]);
    expect(w.net.exportState().blocks).toEqual([]);
    expect(opp()?.stage).toBe("scheduled");
  });

  test("'Don't match me with them again' blocks the booked counterpart and calls the meeting off", async () => {
    const { w, opp } = await bookedPair();
    const from = w.mark();
    await w.say("a", "Don't match me with them again");
    expect(w.net.exportState().blocks).toEqual(["a|b"]);
    expect(opp()?.stage).toBe("closed");
    expect(w.to("a", from).map(s => s.body)).toEqual([copy.blocked]);
    expect(w.to("b", from).map(s => s.body)).toEqual([copy.declinedQuiet]);
  });

  test.each([
    "Do not match me with him again",
    "Never match me with her again",
    "Don't pair me with them again",
    "Please don't match me with this person again",
    "Don't match me with Ben again",
    "Don't match me with them anymore",
    "Don't match me with them, please",
  ])("a direct no-match request blocks the booked counterpart: %s", async text => {
    const { w, opp } = await bookedPair();
    await w.say("a", text);
    expect(w.net.exportState().blocks).toEqual(["a|b"]);
    expect(opp()?.stage).toBe("closed");
  });

  test("a comma polite tail does not turn a generic no-match target into a block", () => {
    for (const text of ["Don't match me with anyone, please", "Don't match me with anyone again, please", "Don't match me with anyone, thanks"]) {
      expect(classify(text).kind).toBe("other");
    }
    expect(classify("Don't match me with them, please")).toMatchObject({ kind: "block", target: "them" });
  });

  test.each([
    "Don't match me with anyone again",
    "Don't match me with anyone, please",
    "Don't match me with anyone again, please",
    "Don't match me with anyone, thanks",
    "Don't match me with everyone",
    "If he texts again, don't match me with them again",
    "Don't match me with them again tomorrow",
    "He said don't match me with them again",
    "Never match me with them again if he apologizes",
  ])("a generic, conditional, delayed or quoted no-match form blocks nobody: %s", async text => {
    const { w, opp } = await bookedPair();
    await w.say("a", text);
    expect(w.net.exportState().blocks).toEqual([]);
    expect(opp()?.stage).toBe("scheduled");
  });
});
