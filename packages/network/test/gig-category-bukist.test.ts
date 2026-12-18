import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a bukist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a bukist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 bukists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two bukists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("the bare instrument or a bukist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a buk in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a bukistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("counted, refused, and audience bukists behave like other gig roles", () => {
  expect(isGigCommand("need 2 bukists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two bukists?")).toBe(false);
  expect(parseGigPosting("post a gig: need 2 tutors, not a bukist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no bukists needed").category).toBeUndefined();
  expect(parseGigPosting("need a tutor for three bukists").slots).toBeUndefined();
});

test.each([
  ["need two bukists", "creative", 2],
  ["post a gig: need a bukist", "creative", 1],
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
