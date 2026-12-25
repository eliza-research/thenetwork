import { expect, test } from "vitest";
import { fromLocal } from "@thenetwork/core";
import { plans } from "@thenetwork/engine";
import { availabilityTags } from "../src/classify.ts";
import { Mini } from "./mini.ts";

test("a stated day part stays with its own day group in availability tags", () => {
  expect(availabilityTags("free mornings on weekdays and evenings on weekends")).toEqual([
    "evening:Sun", "morning:Mon", "morning:Tue", "morning:Wed", "morning:Thu", "morning:Fri", "evening:Sat",
  ]);
  expect(availabilityTags("free evenings on weekdays, mornings on weekends")).toEqual([
    "morning:Sun", "evening:Mon", "evening:Tue", "evening:Wed", "evening:Thu", "evening:Fri", "morning:Sat",
  ]);
  expect(availabilityTags("free mornings on Saturday and evenings on Sunday")).toEqual(["evening:Sun", "morning:Sat"]);
  expect(availabilityTags("free evenings on Tuesday and mornings on Saturday")).toEqual(["evening:Tue", "morning:Sat"]);
  expect(availabilityTags("evenings on Tue and Thu")).toEqual(["evening:Tue", "evening:Thu"]);
  expect(availabilityTags("mornings and evenings on weekends")).toEqual(["morning:Sun", "evening:Sun", "morning:Sat", "evening:Sat"]);
});

test("an excluded weekday range refuses its interior days too", () => {
  // spec/planFormation.md, "The member's latest weekly answer takes precedence":
  // named exclusions are removed from a group of days before storing.
  expect(availabilityTags("weekday evenings except Wednesday through Friday"))
    .toEqual(["evening:Mon", "evening:Tue"]);
  expect(availabilityTags("weekday evenings except Wed-Fri"))
    .toEqual(["evening:Mon", "evening:Tue"]);
  expect(availabilityTags("Mon-Fri evenings but Tuesday through Thursday"))
    .toEqual(["evening:Mon", "evening:Fri"]);
  // Controls: separately named exclusions leave the day between them, a
  // positive range keeps every day, and one named day excludes only itself.
  expect(availabilityTags("weekday evenings except Wednesday and Friday"))
    .toEqual(["evening:Mon", "evening:Tue", "evening:Thu"]);
  expect(availabilityTags("Wednesday through Friday evenings"))
    .toEqual(["evening:Wed", "evening:Thu", "evening:Fri"]);
  expect(availabilityTags("weekday evenings except Thursday"))
    .toEqual(["evening:Mon", "evening:Tue", "evening:Wed", "evening:Fri"]);
  // A day part after the range qualifies every day in it, so the other part
  // of those days stays available.
  expect(availabilityTags("weekday mornings and evenings except Wednesday through Friday evenings"))
    .toEqual(["morning:Mon", "evening:Mon", "morning:Tue", "evening:Tue", "morning:Wed", "morning:Thu", "morning:Fri"]);
  expect(availabilityTags("mornings and evenings on weekdays except Wednesday through Friday mornings"))
    .toEqual(["morning:Mon", "evening:Mon", "morning:Tue", "evening:Tue", "evening:Wed", "evening:Thu", "evening:Fri"]);
  // A meal after the range qualifies it like its day part: dinner is the
  // evening, breakfast and brunch are the morning, so the other part of
  // those days stays available instead of the whole days being refused.
  const mealPrefix = "weekday mornings and evenings except Wed through Fri ";
  expect(availabilityTags(`${mealPrefix}dinner`)).toEqual(availabilityTags(`${mealPrefix}evenings`));
  expect(availabilityTags(`${mealPrefix}breakfast`)).toEqual(availabilityTags(`${mealPrefix}mornings`));
  expect(availabilityTags(`${mealPrefix}brunch`)).toEqual(availabilityTags(`${mealPrefix}mornings`));
  // Explicitly listed days get the same refused-range filtering as a group.
  expect(availabilityTags("Monday Tuesday Wednesday Thursday Friday evenings except Wednesday through Friday"))
    .toEqual(["evening:Mon", "evening:Tue"]);
  expect(availabilityTags("Monday Tuesday Wednesday Thursday Friday mornings and evenings except Wednesday through Friday evenings"))
    .toEqual(["morning:Mon", "evening:Mon", "morning:Tue", "evening:Tue", "morning:Wed", "morning:Thu", "morning:Fri"]);
  // A refused range that wraps past Sunday refuses the wrapped days too,
  // and the weeknights token filters against the completed refused set.
  expect(availabilityTags("every evening except Friday through Monday"))
    .toEqual(["evening:Tue", "evening:Wed", "evening:Thu"]);
  expect(availabilityTags("weeknights except Wednesday through Friday"))
    .toEqual(["evening:Mon", "evening:Tue"]);
});

test("a weekly check-in with two day-part groups stores each part with its own days", async () => {
  // spec/product/stories.md, "Story F17 — Schedule a meeting": use stated availability.
  // spec/planFormation.md, "The member's latest weekly answer takes precedence"
  const tz = "America/New_York";
  const clockDay = (day: number, hour: number) => fromLocal(2026, 10, day, hour, tz);
  const mini = new Mini([{ id: "a", name: "Ana", age: 30 }], { growth: false, matchingEnabled: false });
  mini.clock.set(clockDay(25, 13));
  await mini.onboard("a");
  await mini.say("a", "WEEKLY");
  expect(await mini.runUntil(() => mini.to("a").some(message => message.meta.checkIn), 10 * 60 * 60 * 1000)).toBe(true);

  const now = clockDay(26, 13);
  mini.clock.set(now);
  await mini.say("a", "I'm free mornings on weekdays and evenings on weekends.");
  const member = mini.net.exportState().members.find(m => m.id === "a");
  expect(member?.availability?.at(-1)?.tags).toEqual([
    "evening:Sun", "morning:Mon", "morning:Tue", "morning:Wed", "morning:Thu", "morning:Fri", "evening:Sat",
  ]);
  const window = (day: number, hour: number) => ({ start: clockDay(day, hour), end: clockDay(day, hour + 1) });
  // Tuesday morning and Saturday evening match the stated windows; Tuesday evening does not.
  expect(plans.planWindowMatchesStated(member?.stated, window(27, 9), now)).toBe(true);
  expect(plans.planWindowMatchesStated(member?.stated, window(27, 18), now)).toBe(false);
  expect(plans.planWindowMatchesStated(member?.stated, window(31, 18), now)).toBe(true);
  expect(plans.planWindowMatchesStated(member?.stated, window(31, 9), now)).toBe(false);
});
