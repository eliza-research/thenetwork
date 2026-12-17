import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a xylophonist gig reads as creative like a musician gig", () => {
  expect(parseGigPosting("post a gig: need a xylophonist in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need 2 xylophonists in Brooklyn, $50/hr").category).toBe("creative");
  expect(parseGigPosting("post a gig: need a musician in Brooklyn, $50/hr").category).toBe("creative");
});

test("needing a xylophonist starts a gig, a question does not", () => {
  expect(isGigCommand("need a xylophonist in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 xylophonists in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("Do you need a xylophonist?")).toBe(false);
});

test("a refused xylophonist count does not set the slots", () => {
  expect(parseGigPosting("post a gig: need 2 xylophonists in Brooklyn, $50/hr, not 3 xylophonists").slots).toBe(2);
});

test("a stated xylophonist count reaches the confirmed gig", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two xylophonists in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "creative", slots: 2 }]);
});
