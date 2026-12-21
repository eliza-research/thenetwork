import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a khomusist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a khomusist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 khomusists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 1 khomusist, $50/hr, Brooklyn")).toMatchObject({ category: "creative", slots: 1 });
  expect(parseGigPosting("post a gig: need two khomusists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a khomusist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for khomusists").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tutor for three khomusists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: three slots for khomusists")).toMatchObject({ category: "creative", slots: 3 });
  expect(parseGigPosting("post a gig: no khomusists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two khomusists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(isGigCommand("need two khomusists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a khomusist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two khomusists?")).toBe(false);
});

test("a khomusist audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor to help three khomusists").slots).toBeUndefined();
  expect(parseGigPosting("need two photographers to take photos of 12 khomusists").slots).toBe(2);
  expect(isGigCommand("Need a khomusist?")).toBe(false);
});

test.each([
  ["need two khomusists", "creative", 2],
  ["need 1 khomusist", "creative", 1],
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
