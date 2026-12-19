import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a lyreist gig reads as creative like a musician or band gig", () => {
  expect(parseGigPosting("post a gig: need a lyreist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 lyreists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a florist in Brooklyn, $50/hr").category).toBe("creative");
});

test("a singular or counted lyreist request starts a gig", () => {
  expect(isGigCommand("need a lyreist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a freelance lyreist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two lyreists in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a lyreist in Brooklyn, $50/hr")).toMatchObject({
    category: "creative", title: "lyreist", rateUnit: "hourly", rateMinCents: 5000,
  });
  expect(parseGigPosting("post a gig: need two lyreists in Brooklyn, $50/hr")).toMatchObject({
    category: "creative", slots: 2,
  });
});

test("a refused lyreist does not supply the category or count", () => {
  expect(parseGigPosting("post a gig: need 2 tutors, not a lyreist")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no lyreists needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two lyreists, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(parseGigPosting("post a gig: need a tutor for three lyreists").slots).toBeUndefined();
});

test("a question, the instrument alone, or a lookalike is not a lyreist gig", () => {
  expect(isGigCommand("Do you need a lyreist?")).toBe(false);
  expect(isGigCommand("need a lyreist?")).toBe(false);
  expect(parseGigPosting("post a gig: need a lyre in Brooklyn, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: need a lyreistx in Brooklyn, $50/hr").category).toBeUndefined();
});

test("a stated lyreist count reaches the confirmed gig", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "career", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "need two lyreists in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "creative", slots: 2 }]);
});
