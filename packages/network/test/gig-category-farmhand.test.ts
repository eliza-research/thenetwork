import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a farmhand gig reads as labor_moving like a mover or handyman gig", () => {
  expect(parseGigPosting("post a gig: need a farmhand in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need 2 farmhands in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("farmhand counts, starts, and refusals are read like other counted roles", () => {
  expect(parseGigPosting("post a gig: need two farmhands in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 2 });
  expect(parseGigPosting("post a gig: need 3 farmhands in Brooklyn, $50/hr")).toMatchObject({ category: "labor_moving", slots: 3 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a farmhand")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no farmhands needed").category).toBeUndefined();
  expect(isGigCommand("need a farmhand in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 farmhands in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need two farmhands?")).toBe(false);
});

test("a stated farmhand count reaches the confirmed gig", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two farmhands in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "labor_moving", slots: 2 }]);
});
