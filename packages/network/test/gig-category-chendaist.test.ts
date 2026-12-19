import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a chendaist gig reads as creative like a florist or magician gig", () => {
  expect(parseGigPosting("post a gig: need a chendaist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 chendaists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("a chenda or a chendaist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a chenda in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a chendaistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 1 chendaist, $50/hr, Brooklyn")).toMatchObject({ category: "creative", slots: 1 });
  expect(parseGigPosting("post a gig: need two chendaists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a chendaist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for chendaists").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tutor for three chendaists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: three slots for chendaists")).toMatchObject({ category: "creative", slots: 3 });
  expect(parseGigPosting("post a gig: need a chendaist for 2 slots").slots).toBe(2);
  expect(parseGigPosting("post a gig: no chendaists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two chendaists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(isGigCommand("Do you need two chendaists?")).toBe(false);
});

test("a chendaist audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor to help three chendaists").slots).toBeUndefined();
  expect(parseGigPosting("need a tutor to help three chendaists and 2 bartenders").slots).toBeUndefined();
  expect(parseGigPosting("need a tutor to help three chendaists, two slots")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("need two photographers to take photos of 12 chendaists").slots).toBe(2);
  expect(parseGigPosting("need a chendaist to serve 12 people").slots).toBeUndefined();
  expect(isGigCommand("Need two chendaists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a chendaist?")).toBe(false);
  expect(isGigCommand("We don't need two chendaists in Brooklyn, $50/hr")).toBe(false);
});

test.each([
  ["need two chendaists", "creative", 2],
  ["need a tutor for three chendaists", "tutoring", 1],
  ["need two florists", "creative", 2],
  ["post a gig: need a chendaist, not 4 slots, 3 slots", "creative", 3],
  ["need a photographer to take photos of 12 chendaists", "photography", 1],
] as const)("the poster confirms the requested worker count for %s", async (request, category, slots) => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "career", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", request + " in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category, slots }]);
});
