import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a garkuist gig reads as creative like a florist or magician gig", () => {
  expect(parseGigPosting("post a gig: need a garkuist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 garkuists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a garku player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need garku players in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a bare garku or a garkuist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a garku in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a garkuistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("a singular or counted garkuist request starts a gig", () => {
  expect(isGigCommand("need a garkuist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a garku player in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a freelance garkuist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 garkuists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 garku players in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a garkuist?")).toBe(false);
  expect(isGigCommand("We don't need a garku player in Brooklyn, $50/hr")).toBe(false);
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need two garkuists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two garku players in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a garkuist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no garku players needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two garkuists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("need a tutor to help three garkuists").slots).toBeUndefined();
});

test("a stated garku player count reaches the confirmed gig", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "career", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "need two garku players in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "creative", slots: 2 }]);
});
