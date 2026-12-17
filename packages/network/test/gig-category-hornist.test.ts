import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a hornist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a hornist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 hornists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two hornists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("a hornist request starts a gig, a question or refusal does not", () => {
  expect(isGigCommand("need a hornist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 hornists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a hornist?")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 tutors, not a hornist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no hornists needed").category).toBeUndefined();
});

test.each([
  ["need two hornists", "creative", 2],
  ["need a hornist", "creative", 1],
] as const)("the poster confirms the requested hornist count for %s", async (request, category, slots) => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", request + " in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category, slots }]);
});
