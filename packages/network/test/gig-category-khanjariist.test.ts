import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a khanjariist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a khanjariist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 khanjariists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("the instrument alone or a khanjariist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a khanjari in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a khanjariistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 1 khanjariist, $50/hr, Brooklyn")).toMatchObject({ category: "creative", slots: 1 });
  expect(parseGigPosting("post a gig: need two khanjariists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a khanjariist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for khanjariists").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tutor for three khanjariists").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: three slots for khanjariists")).toMatchObject({ category: "creative", slots: 3 });
  expect(parseGigPosting("post a gig: no khanjariists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two khanjariists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(isGigCommand("need a khanjariist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 khanjariists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two khanjariists?")).toBe(false);
  expect(isGigCommand("We don't need a khanjariist in Brooklyn, $50/hr")).toBe(false);
});

test("a khanjariist audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor to help three khanjariists").slots).toBeUndefined();
  expect(parseGigPosting("need two photographers to take photos of 12 khanjariists").slots).toBe(2);
  expect(parseGigPosting("need a khanjariist to play for 12 people").slots).toBeUndefined();
});

test.each([
  ["need two khanjariists", "creative", 2],
  ["need a khanjariist", "creative", 1],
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
