import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a yueqinist gig reads as creative like a florist or magician gig", () => {
  expect(parseGigPosting("post a gig: need a yueqinist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 yueqinists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 1 yueqinist, $50/hr, Brooklyn")).toMatchObject({ category: "creative", slots: 1 });
  expect(parseGigPosting("post a gig: need two yueqinists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a yueqinist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for yueqinists").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tutor for three yueqinists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: three slots for yueqinists")).toMatchObject({ category: "creative", slots: 3 });
  expect(parseGigPosting("post a gig: no yueqinists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two yueqinists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(isGigCommand("need 2 yueqinists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two yueqinists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two yueqinists?")).toBe(false);
  expect(isGigCommand("Need 2 yueqinists?")).toBe(false);
});

test("a yueqinist audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor to help three yueqinists").slots).toBeUndefined();
  expect(parseGigPosting("need a tutor to help three yueqinists, two slots")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("need two photographers to take photos of 12 yueqinists").slots).toBe(2);
  expect(parseGigPosting("post a gig: need a yueqinist to serve 12 people").slots).toBeUndefined();
});

test.each([
  ["need two yueqinists", "creative", 2],
  ["post a gig: need a yueqinist, not 4 slots, 3 slots", "creative", 3],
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
