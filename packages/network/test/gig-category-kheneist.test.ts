import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a kheneist gig reads as creative like other musician gigs", () => {
  expect(parseGigPosting("post a gig: need a kheneist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 kheneists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two kheneists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("the instrument or a lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a khene in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a kheneistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("a refused or audience kheneist never supplies category or count", () => {
  expect(parseGigPosting("post a gig: no kheneists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need 2 tutors, not a kheneist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two kheneists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: need a tutor for three kheneists")).toMatchObject({ category: "tutoring" });
  expect(parseGigPosting("post a gig: need a tutor for three kheneists").slots).toBeUndefined();
});

test("a kheneist request starts a gig, a question or refusal does not", () => {
  expect(isGigCommand("need a kheneist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 kheneists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a kheneist?")).toBe(false);
  expect(isGigCommand("Do you need two kheneists?")).toBe(false);
  expect(isGigCommand("We don't need a kheneist in Brooklyn, $50/hr")).toBe(false);
});

test.each([
  ["need a kheneist", "creative", 1],
  ["need two kheneists", "creative", 2],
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
