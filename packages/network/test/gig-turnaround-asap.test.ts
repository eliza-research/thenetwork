import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("ASAP reads as the same-day turnaround it states", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr, ASAP").turnaround).toBe("same_day");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr, as soon as possible").turnaround).toBe("same_day");
});

test("no rush reads as a flexible turnaround", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr, no rush").turnaround).toBe("flexible");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr, whenever works").turnaround).toBe("flexible");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr, not ASAP, no rush").turnaround).toBe("flexible");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr, isn't ASAP, no rush").turnaround).toBe("flexible");
  expect(parseGigPosting("need a mover, don't need it ASAP, no rush").turnaround).toBe("flexible");
  expect(parseGigPosting("need a mover, do not need ASAP, no rush").turnaround).toBe("flexible");
});

test("existing turnarounds are unchanged", () => {
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr, today").turnaround).toBe("same_day");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr, flexible").turnaround).toBe("flexible");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").turnaround).toBeUndefined();
});

test("payment and reply urgency do not replace the work deadline", () => {
  for (const condition of ["paid ASAP", "payment is due as soon as possible", "ASAP payment", "reply ASAP",
    "pay USD 50/hr ASAP", "paid $500 fixed ASAP", "ASAP not needed", "no need for ASAP", "whenever I call", "no rush on payment"]) {
    expect(parseGigPosting("need a mover, " + condition).turnaround, condition).toBeUndefined();
  }
  expect(parseGigPosting("need a mover, paid ASAP, no hurry").turnaround).toBe("flexible");
  for (const condition of ["reply to me ASAP", "respond to me ASAP", "reply back to me ASAP",
    "let me know ASAP", "message me ASAP", "get back to me ASAP"]) {
    expect(parseGigPosting("need a mover, " + condition + ", no rush").turnaround, condition).toBe("flexible");
  }
  expect(parseGigPosting("need a mover tomorrow, respond ASAP").turnaround).toBe("48h");
  expect(parseGigPosting("need a mover ASAP, payment tomorrow").turnaround).toBe("same_day");
  expect(parseGigPosting("need a mover this weekend, paid today").turnaround).toBe("this_week");
  expect(parseGigPosting("need a mover at your convenience").turnaround).toBe("flexible");
});

test.each([
  ["not today, this week", "this_week"],
  ["not today but tomorrow", "48h"],
  ["not this week, flexible", "flexible"],
  ["not Saturday, flexible", "flexible"],
  ["not flexible", undefined],
  ["not today or tomorrow, flexible", "flexible"],
  ["not tonight or Saturday or Sunday", undefined],
  ["not today or Saturday, but tomorrow", "48h"],
  ["today or tomorrow", "same_day"],
] as const)("the work deadline respects exclusions in %s", (timing, expected) => {
  expect(parseGigPosting(`need a mover in Brooklyn, $50/hr, ${timing}`).turnaround).toBe(expected);
});

test("a weekend in a later week is outside this week's turnaround", () => {
  for (const when of [
    "next Saturday", "next Sunday", "Saturday next week", "following Saturday", "Saturday after next",
    "Saturday of next week", "the Saturday after next", "a week from Saturday", "Saturday week",
    "following Sunday", "a week from Sunday",
  ]) {
    expect(parseGigPosting(`need a bartender, event ${when}`).turnaround, when).toBeUndefined();
  }
  for (const when of ["Saturday", "this Saturday", "this weekend"]) {
    expect(parseGigPosting(`need a bartender, event ${when}`).turnaround, when).toBe("this_week");
  }
});

test("paydays and prior experience cannot substitute for a work deadline", () => {
  for (const condition of [
    "payday tomorrow", "pay day tomorrow", "paycheck tomorrow", "payroll tomorrow", "same-day payroll",
    "same-day delivery experience", "same-day customer service experience", "experience with same-day delivery",
    "experience with same-day deliveries", "worked same-day gigs before",
  ]) {
    expect(parseGigPosting(`need a bartender, ${condition}, event Saturday`).turnaround, condition).toBe("this_week");
  }
  expect(parseGigPosting("need a bartender, worked same-day events before, event next month").turnaround).toBeUndefined();
  expect(parseGigPosting("need a mover, payday tomorrow, work next Saturday").turnaround).toBeUndefined();
  expect(parseGigPosting("need a mover, same-day delivery experience, work today").turnaround).toBe("same_day");
  expect(parseGigPosting("need a mover, same-day delivery required, payday tomorrow").turnaround).toBe("same_day");
});
