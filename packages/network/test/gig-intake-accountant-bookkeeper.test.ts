import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("an accountant, bookkeeper, or tax preparer request starts gig intake like an assistant", () => {
  expect(isGigCommand("need an assistant, $50/hr")).toBe(true);
  expect(isGigCommand("need an accountant, $50/hr")).toBe(true);
  expect(isGigCommand("need a bookkeeper, $50/hr")).toBe(true);
  expect(isGigCommand("need a tax preparer, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a freelance accountant, $50/hr")).toBe(true);
});

test("a stated count of accounting roles reads as slots", () => {
  expect(isGigCommand("need 2 accountants, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need 2 accountants, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need two bookkeepers, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need 3 tax preparers, $50/hr").slots).toBe(3);
  expect(parseGigPosting("post a gig: need a bookkeeper, $50/hr")).toMatchObject({ category: "writing_ops" });
});

test("questions and uncounted server requests still do not start intake", () => {
  expect(isGigCommand("Do you need an accountant?")).toBe(false);
  expect(isGigCommand("need an accountant?")).toBe(false);
  expect(isGigCommand("need a server for my website")).toBe(false);
});
