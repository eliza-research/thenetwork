import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a topshurist gig reads as creative like a musician or florist gig", () => {
  expect(parseGigPosting("post a gig: need a topshurist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 topshurists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need two topshurists in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a singular topshurist request starts a gig like the counted form", () => {
  expect(isGigCommand("need a topshurist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a topshurist, remote, $50/hr")).toBe(true);
  expect(isGigCommand("need a freelance topshurist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 topshurists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a topshurist in Brooklyn, $50/hr")).toMatchObject({
    category: "creative", title: "topshurist", rateUnit: "hourly", rateMinCents: 5000,
  });
});

test("a refused topshurist, a question, or a lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a tutor, not a topshurist, in Brooklyn, $50/hr")).toMatchObject({ category: "tutoring" });
  expect(parseGigPosting("post a gig: no topshurists needed, $50/hr in Brooklyn").category).toBeUndefined();
  expect(isGigCommand("Do you need a topshurist?")).toBe(false);
  expect(isGigCommand("need a topshurist?")).toBe(false);
  expect(parseGigPosting("post a gig: need a topshuristx in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a topshur in Brooklyn, $50/hr").category).toBeUndefined();
});

test("the poster confirms the requested topshurist count", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "career", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "need two topshurists in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "creative", slots: 2 }]);
});
