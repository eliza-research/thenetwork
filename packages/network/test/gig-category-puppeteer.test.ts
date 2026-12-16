import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a puppeteer gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a puppeteer in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 puppeteers in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("a stated puppeteer count is read, and a refused puppeteer is not", () => {
  expect(parseGigPosting("post a gig: need two puppeteers in Brooklyn, $50/hr")).toMatchObject({ category: "creative", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a puppeteer")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: no puppeteers needed").category).toBeUndefined();
});

test("asking for a puppeteer starts a gig, but a question does not", () => {
  expect(isGigCommand("need a puppeteer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need two puppeteers in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Need a puppeteer?")).toBe(false);
  expect(isGigCommand("Do you need two puppeteers?")).toBe(false);
});

test("a puppeteer offering work reads as a creative gig offer", () => {
  expect(parseNaturalGigIntent("I'm a puppeteer offering puppet shows")).toMatchObject({ side: "offering", category: "creative" });
});

test("a stated puppeteer count reaches the confirmed gig", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two puppeteers in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "creative", slots: 2 }]);
});
