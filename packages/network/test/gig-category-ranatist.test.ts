import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a ranatist gig reads as creative like a florist or magician gig", () => {
  expect(parseGigPosting("post a gig: need a ranatist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 ranatists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a bare ranat or a ranatist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a ranat in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a ranatistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 1 ranatist, $50/hr, Brooklyn")).toMatchObject({ category: "creative", slots: 1 });
  expect(parseGigPosting("post a gig: need two ranatists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a ranatist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for ranatists").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tutor for three ranatists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: three slots for ranatists")).toMatchObject({ category: "creative", slots: 3 });
  expect(parseGigPosting("post a gig: need a ranatist for 2 slots").slots).toBe(2);
  expect(parseGigPosting("post a gig: no ranatists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two ranatists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(isGigCommand("need 2 ranatists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two ranatists?")).toBe(false);
});

test("a ranatist audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor to help three ranatists").slots).toBeUndefined();
  expect(parseGigPosting("need a tutor to help three ranatists, two slots")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("need two photographers to take photos of 12 ranatists").slots).toBe(2);
  expect(parseGigPosting("need a ranatist to play for 12 people").slots).toBeUndefined();
  expect(isGigCommand("We don't need a ranatist in Brooklyn, $50/hr")).toBe(false);
});

test.each([
  ["need two ranatists", "creative", 2],
  ["post a gig: need a ranatist", "creative", 1],
  ["need a tutor for three ranatists", "tutoring", 1],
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
