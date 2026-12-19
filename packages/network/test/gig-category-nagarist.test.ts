import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a nagarist gig reads as creative like a florist or magician gig", () => {
  expect(parseGigPosting("post a gig: need a nagarist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 nagarists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 1 nagarist, $50/hr, Brooklyn")).toMatchObject({ category: "creative", slots: 1 });
  expect(parseGigPosting("post a gig: need two nagarists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a nagarist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for nagarists").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tutor for three nagarists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: three slots for nagarists")).toMatchObject({ category: "creative", slots: 3 });
  expect(parseGigPosting("post a gig: need a nagarist for 2 slots").slots).toBe(2);
  expect(parseGigPosting("post a gig: no nagarists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two nagarists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
});

test("a singular nagarist request starts a gig like the counted form", () => {
  expect(isGigCommand("need a nagarist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a nagarist, $50/hr")).toBe(true);
  expect(isGigCommand("need a freelance nagarist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 nagarists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two nagarists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two nagarists?")).toBe(false);
  expect(isGigCommand("Need a nagarist?")).toBe(false);
  expect(isGigCommand("We don't need a nagarist in Brooklyn, $50/hr")).toBe(false);
});

test("a nagarist audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor to help three nagarists").slots).toBeUndefined();
  expect(parseGigPosting("need a tutor to help three nagarists and 2 bartenders").slots).toBeUndefined();
  expect(parseGigPosting("need a nagarist to perform for 12 people").slots).toBeUndefined();
});

test.each([
  ["need two nagarists", "creative", 2],
  ["need a nagarist", "creative", 1],
  ["need a tutor for three nagarists", "tutoring", 1],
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
