import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a journalist gig reads as writing_ops like a writer or editor gig", () => {
  expect(parseGigPosting("post a gig: need a journalist in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need 2 journalists in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need journalism help in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a writer in Brooklyn, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
});

test("journalist counts as a gig role for start, slots, and refusal", () => {
  expect(isGigCommand("need a journalist in Brooklyn")).toBe(true);
  expect(isGigCommand("looking for a freelance journalist")).toBe(true);
  expect(isGigCommand("need 2 journalists in Brooklyn")).toBe(true);
  expect(isGigCommand("Do you need two journalists?")).toBe(false);
  expect(parseGigPosting("post a gig: need 3 journalists, not 2 movers, $50/hr").slots).toBe(3);
  expect(parseGigPosting("post a gig: need a mover, not a journalist, $50/hr").category).toBe("labor_moving");
});

test("a stated journalist count reaches the confirmed gig", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "post a gig: need two journalists in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "writing_ops", slots: 2 }]);
});
