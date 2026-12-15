import { expect, test } from "vitest";
import { detectGigScam, isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a social media manager gig reads like other writing/ops gigs", () => {
  expect(isGigCommand("need a social media manager in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a social media manager in Brooklyn, $50/hr")).toMatchObject({
    category: "writing_ops",
  });
  expect(parseGigPosting("post a gig: need social media managers, $50/hr").category).toBe("writing_ops");
});

test("a counted social media manager gig reads its slots", () => {
  expect(isGigCommand("need 2 social media managers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need 2 social media managers in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "writing_ops",
  });
  expect(isGigCommand("need two social media managers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need two social media managers, $50/hr")).toMatchObject({
    slots: 2, category: "writing_ops",
  });
});

test("social media manager counts keep their guards", () => {
  expect(isGigCommand("Do you need a social media manager?")).toBe(false);
  expect(isGigCommand("Do you need two social media managers?")).toBe(false);
  expect(parseGigPosting("post a gig: $75 social media manager in Brooklyn").slots).toBeUndefined();
  expect(detectGigScam("social media manager")).toBe(false);
  expect(detectGigScam("onlyfans manager")).toBe(true);
});
