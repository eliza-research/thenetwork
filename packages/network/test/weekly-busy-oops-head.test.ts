import { expect, test } from "vitest";
import { DAY, fromLocal } from "@thenetwork/core";
import { plans } from "@thenetwork/engine";
import { explicitlyBusyThisWeek } from "../src/classify.ts";
import { Mini } from "./mini.ts";

// spec/planFormation.md, "The member's latest weekly answer takes precedence":
// "A clear answer that the whole week is busy records an empty week."
test.each([
  "oops, I'm busy this week.",
  "oops, I'm too busy this week.",
  "oops, this week is full",
  "oops, I'm not free this week",
  "oops, busy week, nothing free",
  "oops! I'm busy this week.",
  "oops. I'm busy this week.",
  "oops I'm busy this week",
  "Oops, I'm busy this week.",
  "oops, sorry, I'm busy this week.",
  "oops, I'm pretty packed this week",
  "oops, I'm completely packed this week.",
  "oops, nothing free this week",
  "oops, no free time this week",
  "oops, I'm busy this week, thanks",
  "oops, I am busy this week",
])("an oops-headed whole-week busy weekly reply %j reads as busy", reply => {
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
  "oops, I'm busy next week.",
  "oops, I'm busy today.",
  "oops",
  "oops, thanks",
  "oops, I'm busy this week, but free Friday",
  "oops, I'm busy this week if it rains",
  "oops, maybe I'm busy this week",
  "oops, tell them I'm busy this week",
  "oops, I'm busy this week, lol",
  "oops, I'm busy this weekend",
  "oops, I'm busy this week?",
])("an oops-headed non-whole-week-busy reply %j stays unread", reply => {
  expect(explicitlyBusyThisWeek(reply)).toBe(false);
});

test.each([
  "oops, I'm busy this week.",
  "oops, I'm too busy this week.",
])("an oops-headed whole-week busy weekly reply %j records an empty week", async reply => {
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
