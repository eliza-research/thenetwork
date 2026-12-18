import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a ponglangist gig reads as creative like a musician or florist gig", () => {
  expect(parseGigPosting("post a gig: need a ponglangist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need pong lang in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a singular ponglangist request starts a gig like the counted form", () => {
  expect(isGigCommand("need a ponglangist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a ponglangist, remote, $50/hr")).toBe(true);
  expect(isGigCommand("need a freelance ponglangist in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a ponglangist in Brooklyn, $50/hr")).toMatchObject({
    category: "creative", title: "ponglangist", rateUnit: "hourly", rateMinCents: 5000,
  });
  expect(isGigCommand("need 2 ponglangists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need two ponglangists in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "creative",
  });
});

test("a stated ponglangist count reaches the confirmed gig", async () => {
  expect(isGigCommand("Do you need two ponglangists?")).toBe(false);
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "career", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two ponglangists in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "creative", slots: 2 }]);
});

test("a question or refusal about a ponglangist is not a gig command", () => {
  expect(isGigCommand("Do you need a ponglangist?")).toBe(false);
  expect(isGigCommand("need a ponglangist?")).toBe(false);
  expect(isGigCommand("We don't need a ponglangist in Brooklyn, $50/hr")).toBe(false);
  expect(parseGigPosting("post a gig: no ponglangists needed, need a tutor in Brooklyn, $50/hr"))
    .toMatchObject({ category: "tutoring", title: "tutor" });
  expect(parseGigPosting("post a gig: not two ponglangists, need three tutors in Brooklyn, $50/hr"))
    .toMatchObject({ category: "tutoring", slots: 3 });
});

test("a ponglangist audience never supplies the worker count", () => {
  expect(parseGigPosting("post a gig: need a tutor for three ponglangists in Brooklyn, $50/hr"))
    .toMatchObject({ category: "tutoring", title: "tutor" });
  expect(parseGigPosting("post a gig: need a tutor for three ponglangists in Brooklyn, $50/hr").slots)
    .toBeUndefined();
});
