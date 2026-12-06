import { expect, test } from "vitest";
import { copy } from "../src/copy.ts";
import { Mini } from "./mini.ts";

const climber = (id: string, name: string) => ({ id, name, age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], skills: ["belaying"], wants: [{ objective: "find a regular climbing partner", category: "hobby" as const }] });

const names: Record<string, string> = { a: "Ana Diaz", b: "Ben Ito", c: "Cy Moss", d: "Dee Park" };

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

const going = (opp: ReturnType<typeof Object>) => (opp as { status: [string, string][] }).status.filter(([, status]) => status === "yes").map(([member]) => member).sort();

test("a booked group member who texts that they can't make it leaves the roster and the rest hear it is still on", async () => {
  const { w, opp } = await bookedGroup();
  await w.until(22);
  const mark = w.mark();
  await w.say("b", "I can't make it anymore.");
  expect(going(opp())).toEqual(["a", "c", "d"]);
  expect(opp().stage).toBe("scheduled");
  await w.until(10);
  const stillOn = copy.dropNotice("", true);
  expect(w.to("c", mark).some(s => s.body.includes(stillOn))).toBe(true);
});

test("a booked group member who texts that they need to drop out of the group leaves the roster and the rest hear it is still on", async () => {
  const { w, opp } = await bookedGroup();
  await w.until(22);
  const mark = w.mark();
  await w.say("b", "I need to drop out of the group");
  expect(going(opp())).toEqual(["a", "c", "d"]);
  expect(opp().stage).toBe("scheduled");
  await w.until(10);
  const stillOn = copy.dropNotice("", true);
  expect(w.to("c", mark).some(s => s.body.includes(stillOn))).toBe(true);
  expect(w.to("a", mark).some(s => s.body.includes(stillOn))).toBe(true);
});

test("a booked group of three closes when a member texts that they are dropping out", async () => {
  const { w, opp } = await bookedGroup(["a", "b", "c"]);
  await w.until(22);
  const mark = w.mark();
  await w.say("b", "I'm dropping out");
  expect(going(opp())).toEqual(["a", "c"]);
  expect(opp().stage).toBe("closed");
  await w.until(10);
  const off = copy.dropNotice("", false);
  expect(w.to("a", mark).some(s => s.body.includes(off))).toBe(true);
});

test("a booked group member who texts drop me out of the group leaves the roster", async () => {
  const { w, opp } = await bookedGroup();
  await w.until(22);
  await w.say("b", "drop me out of the group");
  expect(going(opp())).toEqual(["a", "c", "d"]);
  expect(opp().stage).toBe("scheduled");
});

test.each([
  "I don't want to drop out",
  "don't drop me out",
  "Should I drop out of the group?",
  "I dropped out of college years ago",
  "My brother might drop out of school",
  "I need to drop out of school",
])("non-dropout %s keeps the booked group roster", async text => {
  const { w, opp } = await bookedGroup();
  await w.say("b", text);
  expect(going(opp())).toEqual(["a", "b", "c", "d"]);
  expect(opp().stage).toBe("scheduled");
});
