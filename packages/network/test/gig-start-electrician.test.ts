import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, type GigPosting } from "../src/gigs.ts";
import { Mini } from "./mini.ts";

test("a single electrician request starts a gig like a handyman request", () => {
  expect(isGigCommand("need an electrician in Brooklyn, $80/hr")).toBe(true);
  expect(isGigCommand("looking for an electrician in Brooklyn, $80/hr")).toBe(true);
  expect(isGigCommand("seeking an electrician in Brooklyn, $80/hr")).toBe(true);
  expect(isGigCommand("need a freelance electrician in Brooklyn, $80/hr")).toBe(true);
  expect(isGigCommand("need 2 electricians in Brooklyn, $80/hr")).toBe(true);
  expect(isGigCommand("need a handyman in Brooklyn, $50/hr")).toBe(true);
});

test("an electrician question is not a gig command", () => {
  expect(isGigCommand("Do you need an electrician?")).toBe(false);
  expect(isGigCommand("need an electrician?")).toBe(false);
});

test("the poster confirms a single electrician gig", async () => {
  expect(parseGigPosting("need an electrician in Brooklyn, $80/hr")).toMatchObject({
    title: "electrician", rateUnit: "hourly", rateMinCents: 8000,
  });
  const gigs: GigPosting[] = [];
  const w = new Mini([{ id: "mgr", name: "Morgan Lee", age: 30 }], {
    app: "peon", plans: false, hooks: { postings: true }, onGigPosting: gig => gigs.push(gig),
  });
  await w.onboard("mgr");
  await w.say("mgr", "need an electrician in Brooklyn, $80/hr");
  expect(gigs).toHaveLength(0);
  await w.say("mgr", "yes");
  expect(gigs).toMatchObject([{ title: "electrician", slots: 1 }]);
});
