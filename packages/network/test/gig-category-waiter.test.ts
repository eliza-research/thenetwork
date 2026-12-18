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

test("a waiter audience never supplies the worker count", () => {
  expect(parseGigPosting("need a tutor to help three waiters").slots).toBeUndefined();
  expect(parseGigPosting("need a tutor to help three waiters and 2 bartenders").slots).toBeUndefined();
  expect(parseGigPosting("need a tutor to help three waiters, two slots")).toMatchObject({ category: "tutoring", slots: 2 });
  expect(parseGigPosting("need two photographers to take photos of 12 waiters").slots).toBe(2);
  expect(parseGigPosting("need a waiter to serve 12 people").slots).toBeUndefined();
  expect(isGigCommand("Need a waiter?")).toBe(false);
  expect(isGigCommand("We don't need a waitress in Brooklyn, $50/hr")).toBe(false);
});

test.each([
  ["need two hostesses", "event_staff", 2],
  ["need two interpreters", "writing_ops", 2],
  ["need a tutor for three florists", "tutoring", 1],
  ["need two waiters", "event_staff", 2],
  ["need a waiter", "event_staff", 1],
  ["need a waitress", "event_staff", 1],
  ["post a gig: need a waiter, not 4 slots, 3 slots", "event_staff", 3],
  ["need a photographer to take photos of 12 waiters", "photography", 1],
] as const)("the poster confirms the requested worker count for %s", async (request, category, slots) => {
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "career", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", request + " in Brooklyn, $50/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ category, slots }]);
});
