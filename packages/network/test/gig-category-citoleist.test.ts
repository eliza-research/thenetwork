import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a citoleist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a citoleist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 citoleists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("needing a citoleist starts a gig, a question does not", () => {
  expect(isGigCommand("need a citoleist in Brooklyn")).toBe(true);
  expect(isGigCommand("need 2 citoleists in Brooklyn")).toBe(true);
  expect(isGigCommand("Do you need a citoleist?")).toBe(false);
});

test("a refused citoleist count does not set the slots", () => {
  const draft = parseGigPosting("post a gig: need 2 waiters in Brooklyn, $50/hr, no citoleists");
  expect(draft.category).toBe("event_staff");
  expect(draft.slots).toBe(2);
});

test("a stated citoleist count reaches the confirmed gig", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two citoleists in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "creative", slots: 2 }]);
});
