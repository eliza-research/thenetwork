import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a morsingist gig reads as creative like a florist or magician gig", () => {
  expect(parseGigPosting("post a gig: need a morsingist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 morsingists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a bare morsing or a morsingist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a morsing in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a morsingistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need two morsingists in Brooklyn, $50/hr"))
    .toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a morsingist"))
    .toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two morsingists, need three tutors"))
    .toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no morsingists needed").category).toBeUndefined();
  expect(parseGigPosting("need a tutor for three morsingists").slots).toBeUndefined();
});

test("a singular morsingist request starts a gig like the counted form", () => {
  expect(isGigCommand("need a morsingist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a morsingist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a freelance morsingist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 morsingists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a morsingist in Brooklyn, $50/hr")).toMatchObject({
    category: "creative", title: "morsingist", rateUnit: "hourly", rateMinCents: 5000,
  });
  expect(isGigCommand("Do you need a morsingist?")).toBe(false);
  expect(isGigCommand("need a morsingist?")).toBe(false);
  expect(isGigCommand("We don't need a morsingist in Brooklyn, $50/hr")).toBe(false);
});

test.each([
  ["need a morsingist", 1],
  ["need two morsingists", 2],
] as const)("the poster confirms the requested worker count for %s", async (request, slots) => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "career", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", request + " in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "creative", slots }]);
});
