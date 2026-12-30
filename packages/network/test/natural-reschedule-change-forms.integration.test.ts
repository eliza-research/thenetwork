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

test("conditional natural reschedule texts ask for a direct time instead of starting an offer", () => {
  const nowMs = Date.UTC(2026, 9, 5, 17);
  const opts = { nowMs, tz: "America/New_York", originalAt };
  for (const text of [
    "move it to Sunday at 2pm if it rains",
    "shift it to Sunday at 2pm if it rains",
    "push it to Sunday at 2pm unless it is sunny",
    "delay it to Sunday at 2pm in case it rains",
    "postpone it to Sunday at 2pm if it rains",
    "bump it to Sunday at 2pm if it rains",
    "change the time to Sunday at 2pm if it rains",
    "push it back an hour if it rains",
  ]) {
    expect(parseNaturalReschedule(text, opts), text).toEqual({ kind: "format" });
  }
  expect(parseNaturalReschedule("move it to Sunday at 2pm", opts)).toEqual({ kind: "request", originalAt, proposedAt });
});

test("a trailing confirmation ask does not block an unconditional reschedule request", () => {
  const nowMs = Date.UTC(2026, 9, 5, 17);
  const opts = { nowMs, tz: "America/New_York", originalAt };
  const expected = { kind: "request", originalAt, proposedAt };
  for (const text of [
    "move it to Sunday at 2pm, let me know if that works",
    "move it to Sunday at 2pm, tell me if that works for you",
    "move it to Sunday at 2pm if that works",
    "move it to Sunday at 2pm if you're ok with that",
    "move it to Sunday at 2pm, lmk if that's ok",
    "push it back an hour, let me know if that works",
  ]) {
    expect(parseNaturalReschedule(text, opts), text).toEqual(
      text.startsWith("push") ? { kind: "request", originalAt, proposedAt: originalAt + HOUR } : expected,
    );
  }
  for (const text of [
    "move it to Sunday at 2pm if it rains, let me know if that works",
    "move it to Sunday at 2pm, let me know if it rains",
    "move it to Sunday at 2pm unless it is sunny, tell me if that works",
  ]) {
    expect(parseNaturalReschedule(text, opts), text).toEqual({ kind: "format" });
  }
});
