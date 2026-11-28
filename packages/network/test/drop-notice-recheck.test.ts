// spec/outboundAdmission.md, "Recheck a queued message at send time": a deferred
// "the rest of you are still on" drop notice goes out only while the recipient
// still holds a seat and the booked group can still continue.
import { expect, test } from "vitest";
import { copy } from "../src/copy.ts";
import { Mini } from "./mini.ts";

const climber = (id: string, name: string) => ({ id, name, age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], skills: ["belaying"], wants: [{ objective: "find a regular climbing partner", category: "hobby" as const }] });

const names: Record<string, string> = { a: "Ana Diaz", b: "Ben Ito", c: "Cy Moss", d: "Dee Park", e: "Eli Fox" };

async function bookedGroup(ids = ["a", "b", "c", "d"]) {
  const w = new Mini(ids.map(id => climber(id, names[id]!)));
  await w.onboard(...ids);
  const id = w.propose(ids);
  await w.answerProbes(ids);
  expect(w.meetings.length).toBe(1);
  const opp = () => w.net.exportState().opps.find(o => o.id === id)!;
  expect(opp().stage).toBe("scheduled");
  return { w, id, opp };
}

const hasText = (w: Mini, id: string, mark: number, text: string) => w.to(id, mark).some(s => s.body.includes(text));

test("a deferred still-on notice is dropped when the recipient then drops and the group closes", async () => {
  const { w, opp } = await bookedGroup();
  await w.until(22); // quiet hours: logistics notices wait
  const mark = w.mark();
  await w.say("b", "I can't make it anymore.");
  expect(opp().stage).toBe("scheduled");
  await w.say("c", "I can't make it anymore.");
  expect(opp().stage).toBe("closed");
  await w.until(10); // past quiet hours: deferred notices flush
  const stillOn = copy.dropNotice("", true);
  const off = copy.dropNotice("", false);
  expect(w.to("c", mark).map(s => s.body).filter(body => body.includes(stillOn))).toEqual([]);
  expect(w.to("a", mark).map(s => s.body).filter(body => body.includes(stillOn))).toEqual([]);
  expect(w.to("a", mark).map(s => s.body).some(body => body.includes(off))).toBe(true);
  expect(w.to("d", mark).map(s => s.body).some(body => body.includes(off))).toBe(true);
});

test("a deferred still-on notice still arrives while the group continues", async () => {
  const { w, opp } = await bookedGroup();
  await w.until(22);
  const mark = w.mark();
  await w.say("b", "I can't make it anymore.");
  expect(opp().stage).toBe("scheduled");
  await w.until(10);
  const stillOn = copy.dropNotice("", true);
  expect(w.to("c", mark).map(s => s.body).some(body => body.includes(stillOn))).toBe(true);
});

test("a deferred still-on notice is dropped when the recipient drops and the group continues", async () => {
  const { w, opp } = await bookedGroup(["a", "b", "c", "d", "e"]);
  await w.until(22);
  const mark = w.mark();
  await w.say("b", "I can't make it anymore.");
  expect(opp().stage).toBe("scheduled");
  await w.say("a", "I can't make it anymore.");
  expect(opp().stage).toBe("scheduled");
  await w.until(10);
  const stillOn = copy.dropNotice("", true);
  expect(hasText(w, "a", mark, stillOn)).toBe(false);
  expect(hasText(w, "c", mark, stillOn)).toBe(true);
});

test("a deferred still-on notice is dropped when a minor signal closes the booking", async () => {
  const { w, opp } = await bookedGroup();
  await w.until(22);
  const mark = w.mark();
  await w.say("b", "I can't make it anymore.");
  expect(opp().stage).toBe("scheduled");
  await w.say("c", "I'm 16, is that ok?");
  expect(opp().stage).toBe("closed");
  await w.until(10);
  const stillOn = copy.dropNotice("", true);
  const off = copy.dropNotice("", false);
  expect(hasText(w, "a", mark, stillOn)).toBe(false);
  expect(hasText(w, "d", mark, stillOn)).toBe(false);
  expect(hasText(w, "a", mark, off)).toBe(true);
  expect(hasText(w, "d", mark, off)).toBe(true);
});
