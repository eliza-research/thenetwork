import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a balabanist gig reads as creative like a florist or magician gig", () => {
  expect(parseGigPosting("post a gig: need a balabanist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 balabanists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
});

test("a bare balaban or a balabanist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a balaban in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a balabanistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need two balabanists in Brooklyn, $50/hr"))
    .toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a balabanist"))
    .toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two balabanists, need three tutors"))
    .toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no balabanists needed").category).toBeUndefined();
  expect(parseGigPosting("need a tutor for three balabanists").slots).toBeUndefined();
});

test("a singular balabanist request starts a gig like the counted form", () => {
  expect(isGigCommand("need a balabanist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a balabanist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a freelance balabanist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 balabanists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a balabanist in Brooklyn, $50/hr")).toMatchObject({
    category: "creative", title: "balabanist", rateUnit: "hourly", rateMinCents: 5000,
  });
  expect(isGigCommand("Do you need a balabanist?")).toBe(false);
  expect(isGigCommand("need a balabanist?")).toBe(false);
  expect(isGigCommand("We don't need a balabanist in Brooklyn, $50/hr")).toBe(false);
});

test.each([
  ["need a balabanist", 1],
  ["need two balabanists", 2],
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
