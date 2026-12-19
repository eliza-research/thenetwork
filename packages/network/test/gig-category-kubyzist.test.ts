import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a kubyzist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a kubyzist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 kubyzists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a kubyz player in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 kubyz players in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a bare kubyz or a kubyzist lookalike does not read as creative", () => {
  expect(parseGigPosting("post a gig: need a kubyz in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a kubyzistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("a singular kubyzist request starts a gig like the counted form", () => {
  expect(isGigCommand("need a kubyzist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a kubyz player, $50/hr")).toBe(true);
  expect(isGigCommand("need a freelance kubyzist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 kubyzists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a kubyzist in Brooklyn, $50/hr")).toMatchObject({
    category: "creative", title: "kubyzist", rateUnit: "hourly", rateMinCents: 5000,
  });
});

test("counted kubyzists read as slots and a refused kubyzist does not", () => {
  expect(parseGigPosting("post a gig: need two kubyzists in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "creative",
  });
  expect(parseGigPosting("post a gig: need two kubyz players in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "creative",
  });
  expect(parseGigPosting("post a gig: need 2 tutors, not a kubyzist")).toMatchObject({
    category: "tutoring", slots: 2,
  });
  expect(parseGigPosting("post a gig: no kubyzists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a tutor for three kubyzists").slots).toBeUndefined();
});

test("a question about a kubyzist is not a gig command", () => {
  expect(isGigCommand("Do you need a kubyzist?")).toBe(false);
  expect(isGigCommand("need a kubyzist?")).toBe(false);
  expect(isGigCommand("We don't need a kubyzist in Brooklyn, $50/hr")).toBe(false);
});

test("a stated kubyzist count reaches the confirmed gig", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "career", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two kubyzists in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "creative", slots: 2 }]);
});
