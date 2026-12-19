import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a ghatamist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a ghatamist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 ghatamists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need ghatamists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 1 ghatamist, $50/hr, Brooklyn")).toMatchObject({ category: "creative", slots: 1 });
  expect(parseGigPosting("post a gig: need two ghatamists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a ghatamist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for ghatamists").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tutor for three ghatamists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: three slots for ghatamists")).toMatchObject({ category: "creative", slots: 3 });
  expect(parseGigPosting("post a gig: need a ghatamist for 2 slots").slots).toBe(2);
  expect(parseGigPosting("post a gig: no ghatamists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two ghatamists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(isGigCommand("need a ghatamist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 ghatamists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two ghatamists?")).toBe(false);
});

test("a ghatamist audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor to help three ghatamists").slots).toBeUndefined();
  expect(parseGigPosting("need a tutor to help three ghatamists and 2 bartenders").slots).toBeUndefined();
  expect(parseGigPosting("need a ghatamist to perform for 12 people").slots).toBeUndefined();
  expect(isGigCommand("Need a ghatamist?")).toBe(false);
  expect(isGigCommand("We don't need a ghatamist in Brooklyn, $50/hr")).toBe(false);
});

test.each([
  ["need two ghatamists", "creative", 2],
  ["need a ghatamist", "creative", 1],
  ["need two florists", "creative", 2],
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
