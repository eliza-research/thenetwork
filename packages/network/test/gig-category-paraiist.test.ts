import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a paraiist gig reads as creative like a magician or florist gig", () => {
  expect(parseGigPosting("post a gig: need a paraiist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 paraiists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a parai player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 parai players in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a singular or counted paraiist request starts a gig", () => {
  expect(isGigCommand("need a paraiist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a parai player, $50/hr")).toBe(true);
  expect(isGigCommand("need a freelance paraiist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 paraiists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a paraiist in Brooklyn, $50/hr")).toMatchObject({
    category: "creative", title: "paraiist", rateUnit: "hourly", rateMinCents: 5000,
  });
  expect(parseGigPosting("post a gig: need two paraiists in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "creative",
  });
  expect(parseGigPosting("post a gig: need two parai players in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "creative",
  });
});

test("a refused paraiist or a paraiist audience does not supply the worker count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a paraiist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two paraiists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no paraiists needed").category).toBeUndefined();
  expect(parseGigPosting("need a tutor for three paraiists").slots).toBeUndefined();
  expect(isGigCommand("Do you need a paraiist?")).toBe(false);
  expect(isGigCommand("need two paraiists?")).toBe(false);
});

test.each([
  ["need a paraiist", 1],
  ["need two paraiists", 2],
  ["need two parai players", 2],
] as const)("the poster confirms the requested paraiist count for %s", async (request, slots) => {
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
