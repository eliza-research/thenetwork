import { expect, test } from "vitest";
import { DAY, fromLocal } from "@thenetwork/core";
import { plans } from "@thenetwork/engine";
import { explicitlyBusyThisWeek } from "../src/classify.ts";
import { Mini } from "./mini.ts";

// spec/planFormation.md, "The member's latest weekly answer takes precedence":
// "A clear answer that the whole week is busy records an empty week."
test.each([
  "hi, I'm busy this week.",
  "hey, I'm busy this week.",
  "hello, I'm busy this week.",
  "hi, I'm too busy this week.",
  "hey, I'm too busy this week.",
  "hello, I'm too busy this week.",
  "hi, this week is full.",
  "hey, this week is full",
  "hello, this week is full",
  "hi, I'm not free this week",
  "hey, I'm not free this week.",
  "hi, busy week, nothing free",
  "hey, busy week, nothing free.",
  "hi! I'm busy this week.",
  "hey. I'm busy this week.",
  "hi I'm busy this week",
  "hello there, I'm busy this week.",
  "hey there! I'm too busy this week.",
  "hello there I'm busy this week",
  "hey, sorry, I'm busy this week.",
  "hi, I'm pretty packed this week",
  "hello, I'm completely packed this week.",
  "hi, nothing free this week",
  "hey, no free time this week",
  "hi, I'm busy this week, thanks",
])("a greeting-headed whole-week busy weekly reply %j reads as busy", reply => {
  expect(explicitlyBusyThisWeek(reply)).toBe(true);
});

test.each([
  "I'm busy this week.",
  "Sorry, I'm busy this week.",
  "I'm too busy this week.",
  "this week is full",
])("a bare or sorry-headed whole-week busy reply %j still reads as busy", reply => {
  expect(explicitlyBusyThisWeek(reply)).toBe(true);
});

test.each([
  "hi, I'm busy next week.",
  "hi, I'm busy today.",
  "hi",
  "hello there",
  "hi there, I'm busy next week.",
  "hi, thanks",
  "hi, I'm busy this week, but free Friday",
  "hi, I'm busy this week if it rains",
  "hi, maybe I'm busy this week",
  "hey, tell them I'm busy this week",
  "hi, I'm busy this week, lol",
  "hey, I'm busy this weekend",
  "hi, I'm busy this week?",
])("a greeting-headed non-whole-week-busy reply %j stays unread", reply => {
  expect(explicitlyBusyThisWeek(reply)).toBe(false);
});

test.each([
  "hi, I'm busy this week.",
  "hey, I'm too busy this week.",
])("a greeting-headed whole-week busy weekly reply %j records an empty week", async reply => {
  const tz = "America/New_York";
  const clockDay = (day: number, hour: number) => fromLocal(2026, 10, day, hour, tz);
  const mini = new Mini([{ id: "a", name: "Ana", age: 30 }], { growth: false, matchingEnabled: false });
  mini.clock.set(clockDay(25, 13));
  await mini.onboard("a");
  await mini.say("a", "WEEKLY");
  expect(await mini.runUntil(() => mini.to("a").some(message => message.meta.checkIn), 10 * 60 * 60 * 1000)).toBe(true);

  const now = clockDay(26, 13);
  mini.clock.set(now);
  await mini.say("a", reply);
  const recorded = mini.net.exportState().members.find(member => member.id === "a")?.stated;
  expect(recorded).toEqual({ windows: [], at: now, until: now + 7 * DAY });
  const inside = { start: clockDay(27, 18), end: clockDay(27, 19) };
  expect(plans.planWindowMatchesStated(recorded, inside, now)).toBe(false);
});
