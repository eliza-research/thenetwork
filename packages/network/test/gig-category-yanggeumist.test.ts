import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a yanggeumist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a yanggeumist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 yanggeumists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two yanggeumists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("the bare instrument or a yanggeumist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a yanggeum in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a yanggeumistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("counted, refused, and audience yanggeumists behave like other gig roles", () => {
  expect(isGigCommand("need 2 yanggeumists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two yanggeumists?")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 tutors, not a yanggeumist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no yanggeumists needed").category).toBeUndefined();
  expect(parseGigPosting("need a tutor for three yanggeumists").slots).toBeUndefined();
});

test.each([
  ["need two yanggeumists", "creative", 2],
  ["post a gig: need a yanggeumist", "creative", 1],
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
