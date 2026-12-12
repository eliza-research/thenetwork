import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a waiter gig reads as event_staff like a server or waitstaff gig", () => {
  expect(parseGigPosting("post a gig: need a waiter in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need 2 waiters in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a waitress in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need waitresses in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a server in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need waitstaff in Brooklyn, $50/hr").category).toBe("event_staff");
});

test("other gig categories are unchanged", () => {
  expect(parseGigPosting("post a gig: need a bartender in Brooklyn, $50/hr").category).toBe("event_staff");
  expect(parseGigPosting("post a gig: need a mover in Brooklyn, $50/hr").category).toBe("labor_moving");
  expect(parseGigPosting("post a gig: need a tutor in Brooklyn, $50/hr").category).toBe("tutoring");
});

test("the worker requested determines the category and count", () => {
  expect(parseGigPosting("post a gig: need 1 waitress, $50/hr, Brooklyn")).toMatchObject({ category: "event_staff", slots: 1 });
  expect(parseGigPosting("post a gig: need two waitresses in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 tutors, not a waiter")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("post a gig: need a tutor for waiters").category).toBe("tutoring");
  expect(parseGigPosting("post a gig: need a tutor for three waiters").slots).toBeUndefined();
  expect(parseGigPosting("post a gig: three slots for waiters")).toMatchObject({ category: "event_staff", slots: 3 });
  expect(parseGigPosting("post a gig: need a waiter for 2 slots").slots).toBe(2);
  expect(parseGigPosting("post a gig: no waiters needed").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not two waiters, need three tutors")).toMatchObject({ category: "tutoring", slots: 3 });
  expect(isGigCommand("Do you need two waiters?")).toBe(false);
});

test("the poster confirms the requested number of waiters", async () => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "need two waiters in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category: "event_staff", slots: 2 }]);
});
