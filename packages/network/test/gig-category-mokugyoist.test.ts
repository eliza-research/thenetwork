import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a mokugyoist gig reads as creative like a florist or magician gig", () => {
  expect(parseGigPosting("post a gig: need a mokugyoist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 mokugyoists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mokugyoistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("need two mokugyoists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("need 3 mokugyoists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 3 });
  expect(isGigCommand("need two mokugyoists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two mokugyoists?")).toBe(false);
  expect(parseGigPosting("not two mokugyoists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("need a tutor to help three mokugyoists").slots).toBeUndefined();
  expect(parseGigPosting("no mokugyoists needed").category).toBeUndefined();
});

test.each([
  ["need two mokugyoists", "creative", 2],
  ["need a mokugyoist", "creative", 1],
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
