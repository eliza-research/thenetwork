import { describe, expect, test } from "vitest";
import { DAY, fromLocal, HOUR } from "@thenetwork/core";
import { plans } from "@thenetwork/engine";
import { explicitlyBusyThisWeek } from "../src/classify.ts";
import { Mini } from "./mini.ts";

describe("thanks-headed whole-week busy weekly reply", () => {
  test.each([
    "thanks, I'm busy this week",
    "thank you, I'm busy this week",
    "thanks, I'm too busy this week",
    "thanks, this week is full",
    "thanks, no free time this week",
    "thanks, nothing free this week",
    "thanks, I'm not free this week",
    "thanks, I'm pretty packed this week",
    "thanks, I'm completely packed this week",
    "thanks so much, I'm busy this week",
    "thank you so much, I'm too busy this week",
    "thx, I'm busy this week",
    "please, I'm busy this week",
    "thanks, busy week, nothing free",
  ])("reads %j as a whole-week busy answer", reply => {
    expect(explicitlyBusyThisWeek(reply)).toBe(true);
  });

  test.each([
    "Sorry, I'm busy this week.",
    "I'm too busy this week.",
    "I'm busy this week, thanks",
    "I'm busy this week, thanks so much",
  ])("keeps the bare and trailing-polite forms %j", reply => {
    expect(explicitlyBusyThisWeek(reply)).toBe(true);
  });

  test.each([
    "thanks",
    "thanks, I'm busy this week, but free Friday",
    "thanks, I'm busy this week if it rains",
    "she said thanks, I'm busy this week",
    "thanks, I'm busy next week",
    "thanks, I'm busy today",
    "thanks, maybe I'm busy this week",
  ])("keeps non-direct replies %j unread as whole-week busy", reply => {
    expect(explicitlyBusyThisWeek(reply)).toBe(false);
  });
});

test.each([
  "thanks, I'm busy this week.",
  "thank you so much, I'm too busy this week.",
])("a thanks-headed whole-week busy weekly reply %j records an empty week", async reply => {
  // spec/planFormation.md, "The member's latest weekly answer takes precedence"
  const tz = "America/New_York";
  const clockDay = (day: number, hour: number) => fromLocal(2026, 10, day, hour, tz);
  const mini = new Mini([{ id: "a", name: "Ana", age: 30 }], { growth: false, matchingEnabled: false });
  mini.clock.set(clockDay(25, 13));
  await mini.onboard("a");
  await mini.say("a", "WEEKLY");
  expect(await mini.runUntil(() => mini.to("a").some(message => message.meta.checkIn), 10 * HOUR)).toBe(true);

  const now = clockDay(26, 13);
  mini.clock.set(now);
  await mini.say("a", reply);
  const recorded = mini.net.exportState().members.find(member => member.id === "a")?.stated;
  expect(recorded).toEqual({ windows: [], at: now, until: now + 7 * DAY });
  const inside = { start: clockDay(27, 18), end: clockDay(27, 19) };
  expect(plans.planWindowMatchesStated(recorded, inside, now)).toBe(false);
});
