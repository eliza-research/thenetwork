import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a tamburist gig reads as creative like a magician or florist gig", () => {
  expect(parseGigPosting("post a gig: need a tamburist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 tamburists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a tambur player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 tambur players in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a magician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a singular or counted tamburist request starts a gig", () => {
  expect(isGigCommand("need a tamburist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a tambur player, $50/hr")).toBe(true);
  expect(isGigCommand("need a freelance tamburist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 tamburists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a tamburist in Brooklyn, $50/hr")).toMatchObject({
    category: "creative", title: "tamburist", rateUnit: "hourly", rateMinCents: 5000,
  });
  expect(parseGigPosting("post a gig: need two tamburists in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "creative",
  });
  expect(parseGigPosting("post a gig: need two tambur players in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "creative",
  });
});

test("a refused tamburist or a tamburist audience does not supply the worker count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a tamburist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: not two tamburists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: no tamburists needed").category).toBeUndefined();
  expect(parseGigPosting("need a tutor for three tamburists").slots).toBeUndefined();
  expect(isGigCommand("Do you need a tamburist?")).toBe(false);
  expect(isGigCommand("need two tamburists?")).toBe(false);
});

test.each([
  ["need a tamburist", 1],
  ["need two tamburists", 2],
  ["need two tambur players", 2],
] as const)("the poster confirms the requested tamburist count for %s", async (request, slots) => {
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
