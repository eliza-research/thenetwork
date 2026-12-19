import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a chanzist gig reads as creative like a musician or florist gig", () => {
  expect(parseGigPosting("post a gig: need a chanzist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 chanzists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a chanza player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a chanzist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a chanzistx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("counted chanzists read as slots and a refused chanzist does not", () => {
  expect(parseGigPosting("post a gig: need two chanzists in Brooklyn, $50/hr")).toMatchObject({
    category: "creative", slots: 2,
  });
  expect(parseGigPosting("post a gig: need 2 chanza players in Brooklyn, $50/hr")).toMatchObject({
    category: "creative", slots: 2,
  });
  expect(parseGigPosting("post a gig: need 2 tutors, not a chanzist")).toMatchObject({
    category: "tutoring", slots: 2,
  });
  expect(parseGigPosting("post a gig: not two chanzists, need three tutors")).toMatchObject({
    category: "tutoring", slots: 3,
  });
  expect(parseGigPosting("post a gig: no chanzists needed").category).toBeUndefined();
});

test("a singular or counted chanzist request starts a gig, a question does not", () => {
  expect(isGigCommand("need a chanzist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a chanza player in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a freelance chanzist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 chanzists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a chanzist?")).toBe(false);
  expect(isGigCommand("need a chanzist?")).toBe(false);
  expect(isGigCommand("We don't need a chanzist in Brooklyn, $50/hr")).toBe(false);
  expect(parseGigPosting("need a chanzist in Brooklyn, $50/hr")).toMatchObject({
    category: "creative", title: "chanzist", rateUnit: "hourly", rateMinCents: 5000,
  });
});

test("a stated chanzist count reaches the confirmed gig", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "career", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two chanzists in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "creative", slots: 2 }]);
});
