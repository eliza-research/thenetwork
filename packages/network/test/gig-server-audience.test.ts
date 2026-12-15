import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

test("a server audience never supplies the worker count, like a waiter audience", () => {
  expect(parseGigPosting("need a tutor for three servers").slots).toBeUndefined();
  expect(parseGigPosting("need a tutor to help three servers").slots).toBeUndefined();
  expect(parseGigPosting("need a photographer to take photos of 12 servers").slots).toBeUndefined();
  expect(parseGigPosting("need a server to train 12 servers").slots).toBeUndefined();
  expect(parseGigPosting("need a tutor to help three servers, two slots")).toMatchObject({ category: "tutoring", slots: 2 });
});

test("requested servers still supply the worker count", () => {
  expect(parseGigPosting("post a gig: need 2 servers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need two servers in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
  expect(parseGigPosting("post a gig: need 2 waiters in Brooklyn, $50/hr")).toMatchObject({ category: "event_staff", slots: 2 });
});
