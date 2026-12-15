import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting, parseNaturalGigIntent } from "../src/gigs.ts";

test("a financial advisor or planner gig reads like a bookkeeper gig", () => {
  expect(isGigCommand("need a financial advisor, $50/hr")).toBe(true);
  expect(isGigCommand("need a financial planner, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a freelance financial advisor, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need a financial advisor, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a financial planner, $50/hr").category).toBe("writing_ops");
});

test("counted financial advisors and planners read as slots, digit or spelled", () => {
  expect(isGigCommand("need 2 financial advisors, $50/hr")).toBe(true);
  expect(isGigCommand("need two financial planners, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 financial advisors, $50/hr")).toMatchObject({ slots: 2, category: "writing_ops" });
  expect(parseGigPosting("post a gig: need two financial planners, $50/hr")).toMatchObject({ slots: 2, category: "writing_ops" });
  expect(parseGigPosting("post a gig: need 2 financial advisors, not 3 financial planners, $50/hr").slots).toBe(2);
});

test("a financial advisor or planner offering services reads as an offerer", () => {
  expect(parseNaturalGigIntent("I'm a financial advisor offering consultations, $50/hr")).toMatchObject({ side: "offering", category: "writing_ops" });
  expect(parseNaturalGigIntent("I'm a financial planner offering consultations, $50/hr")).toMatchObject({ side: "offering", category: "writing_ops" });
});

test("questions, lookalikes, refusals, and other planners are unchanged", () => {
  expect(isGigCommand("Do you need a financial advisor?")).toBe(false);
  expect(isGigCommand("need a financial advisor?")).toBe(false);
  expect(isGigCommand("need a financial advisorx, $50/hr")).toBe(false);
  expect(isGigCommand("need 2 financial plannerx, $50/hr")).toBe(false);
  expect(isGigCommand("need a wedding planner, $50/hr")).toBe(false);
  expect(parseGigPosting("post a gig: need a wedding planner, $50/hr").category).toBeUndefined();
  expect(parseGigPosting("post a gig: not a financial advisor, need a bookkeeper, $50/hr").category).toBe("writing_ops");
  expect(parseGigPosting("post a gig: need a bookkeeper, $50/hr").category).toBe("writing_ops");
});
