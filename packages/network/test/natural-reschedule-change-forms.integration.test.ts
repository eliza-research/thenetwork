import { expect, test } from "vitest";
import { HOUR } from "@thenetwork/core";
import { PLAN_VENUES } from "../src/plans.ts";
import { parseNaturalReschedule } from "../src/rescheduling.ts";
import { Mini } from "./mini.ts";

// spec/meetingReschedule.md, "A request selects one future booking and one viable slot"
const ids = ["a", "b", "c"];
const originalAt = Date.UTC(2026, 9, 10, 17);
const proposedAt = Date.UTC(2026, 9, 11, 18);

async function bookedFixture() {
  const w = new Mini(ids.map(id => ({
    id, name: `${id.toUpperCase()}nton Q`, age: 30, area: "Greenpoint", interests: ["climbing", "hiking"],
    skills: ["belaying"], wants: [{ objective: "find climbing partners", category: "hobby" as const }],
  })), { plans: false });
  await w.onboard(...ids);
  const id = w.propose(ids);
  await w.answerProbes(ids);
  expect(w.meetings).toHaveLength(1);
  const state = w.net.exportState();
  const o = state.opps.find(item => item.id === id)!;
  expect(o.stage).toBe("scheduled");
  const venue = PLAN_VENUES.find(place => place.id === "mccarren-park")!;
  Object.assign(o, { meetingAt: originalAt, venue: venue.name, venueArea: venue.area });
  w.net.importState(state);
  const booking = () => w.net.exportState().opps.find(item => item.id === id)!;
  return { w, booking };
}

test("a booking gets no partial time offer when the trailing amount has no unit", async () => {
  const { w, booking } = await bookedFixture();
  await w.say("a", "push it back an hour and thirty, please");
  await w.run(HOUR);
  expect(booking().meetingAt).toBe(originalAt);
  expect(booking().reschedule).toBeUndefined();
  await w.say("a", "push it back an hour and thirty minutes, please");
  await w.run(HOUR);
  expect(booking()).toMatchObject({ meetingAt: originalAt, reschedule: { proposedAt: originalAt + 1.5 * HOUR, accepted: ["a"], roster: ids } });
});

test("a change-form reschedule text starts an offer for the named day and time", async () => {
  const { w, booking } = await bookedFixture();
  await w.say("a", "change it to Sunday at 2pm");
  await w.run(HOUR);
  expect(booking()).toMatchObject({ meetingAt: originalAt, reschedule: { proposedAt, accepted: ["a"], roster: ids } });
  expect(w.to("a").some(message => message.body.includes("I've asked the others about moving to"))).toBe(true);
});

test("change-form reschedule texts parse to the named start and refusals stay unparsed", () => {
  const nowMs = Date.UTC(2026, 9, 5, 17);
  const opts = { nowMs, tz: "America/New_York", originalAt };
  const expected = { kind: "request", originalAt, proposedAt };
  expect(parseNaturalReschedule("change it to Sunday at 2pm", opts)).toEqual(expected);
  expect(parseNaturalReschedule("change our meeting to Sunday at 2pm", opts)).toEqual(expected);
  expect(parseNaturalReschedule("move my meeting to Sunday at 2pm", opts)).toEqual(expected);
  expect(parseNaturalReschedule("change it to Monday at 2pm", opts)).toEqual({ kind: "request", originalAt, proposedAt: Date.UTC(2026, 9, 5, 18) });
  expect(parseNaturalReschedule("don't change it to Sunday at 2pm", opts)).toBeUndefined();
  expect(parseNaturalReschedule("change my mind about Sunday", opts)).toBeUndefined();
  expect(parseNaturalReschedule("change it to McCarren Park", opts)).toBeUndefined();
  expect(parseNaturalReschedule("change it to Sunday at 2pm if it rains", opts)).toBeUndefined();
});

test("a negated move to a named day or time starts no offer, and a correction still proposes its target", async () => {
  const nowMs = Date.UTC(2026, 9, 5, 17);
  const opts = { nowMs, tz: "America/New_York", originalAt };
  for (const text of [
    "don't move it to Sunday at 2pm",
    "Please don't move it to Sunday",
    "I can't move it to Sunday",
    "I don't want to move it to 3pm",
    "no need to move it to 8pm",
    "why did you move it to Saturday?",
    "don't change the time to Sunday at 2pm",
  ]) expect(parseNaturalReschedule(text, opts)).toBeUndefined();

  const fridayOpts = { nowMs: Date.UTC(2026, 9, 9, 17), tz: "America/New_York", originalAt };
  const monday2pm = Date.UTC(2026, 9, 12, 18);
  expect(parseNaturalReschedule("don't move it to Sunday, move it to Monday at 2pm", fridayOpts))
    .toEqual({ kind: "request", originalAt, proposedAt: monday2pm });
  expect(parseNaturalReschedule("don't move it to Sunday at 2pm, how about Monday at 3pm", fridayOpts))
    .toEqual({ kind: "request", originalAt, proposedAt: Date.UTC(2026, 9, 12, 19) });
  expect(parseNaturalReschedule("move it to Monday at 2pm, don't move it to Sunday", fridayOpts))
    .toEqual({ kind: "request", originalAt, proposedAt: monday2pm });

  const { w, booking } = await bookedFixture();
  await w.say("a", "don't move it to Sunday at 2pm");
  await w.run(HOUR);
  expect(booking().meetingAt).toBe(originalAt);
  expect(booking().reschedule).toBeUndefined();
});

test("a stated calendar date is the proposed day, never the booked day", async () => {
  const opts = { nowMs: Date.UTC(2026, 9, 5, 17), tz: "America/New_York", originalAt };
  const oct17at2pm = Date.UTC(2026, 9, 17, 18);
  for (const text of [
    "can we move it to October 17 at 2pm",
    "move it to the 17th at 2pm",
    "how about 10/17 at 2pm?",
    "move it to Oct 17th at 2pm",
    "move it to 17 October at 2pm",
  ]) expect(parseNaturalReschedule(text, opts)).toEqual({ kind: "request", originalAt, proposedAt: oct17at2pm });
  expect(parseNaturalReschedule("move it to October 17", opts))
    .toEqual({ kind: "request", originalAt, proposedAt: Date.UTC(2026, 9, 17, 17) });
  expect(parseNaturalReschedule("move it to Sunday, October 11 at 2pm", opts))
    .toEqual({ kind: "request", originalAt, proposedAt });
  expect(parseNaturalReschedule("move it to Monday, October 11 at 2pm", opts)).toBeUndefined();
  expect(parseNaturalReschedule("move it to October 32 at 2pm", opts)).toBeUndefined();
  expect(parseNaturalReschedule("move it to 2/30 at 2pm", opts)).toBeUndefined();

  const { w, booking } = await bookedFixture();
  await w.say("a", "can we move it to October 11 at 2pm");
  await w.run(HOUR);
  expect(booking()).toMatchObject({ meetingAt: originalAt, reschedule: { proposedAt, accepted: ["a"], roster: ids } });
});

test("a relative shift combined with a named day applies to that day", () => {
  const opts = { nowMs: Date.UTC(2026, 9, 5, 17), tz: "America/New_York", originalAt };
  expect(parseNaturalReschedule("can we move it to Sunday, an hour later", opts))
    .toEqual({ kind: "request", originalAt, proposedAt });
  expect(parseNaturalReschedule("how about Sunday an hour later?", opts))
    .toEqual({ kind: "request", originalAt, proposedAt });
  expect(parseNaturalReschedule("move it to Sunday, an hour earlier", opts))
    .toEqual({ kind: "request", originalAt, proposedAt: Date.UTC(2026, 9, 11, 16) });
  expect(parseNaturalReschedule("can we push it back an hour", opts))
    .toEqual({ kind: "request", originalAt, proposedAt: originalAt + HOUR });
  expect(parseNaturalReschedule("don't move it to Sunday, an hour later", opts)).toBeUndefined();
  expect(parseNaturalReschedule("don't move it to Sunday an hour later", opts)).toBeUndefined();
  const mondayShifted = { kind: "request", originalAt, proposedAt: Date.UTC(2026, 9, 12, 18) };
  expect(parseNaturalReschedule("don't move it to Sunday, move it to Monday, an hour later", opts))
    .toEqual(mondayShifted);
  expect(parseNaturalReschedule("move it to Monday, an hour later, don't move it to Sunday", opts))
    .toEqual(mondayShifted);
});
