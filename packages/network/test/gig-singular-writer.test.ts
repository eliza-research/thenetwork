import { expect, test } from "vitest";
import { isGigCommand, parseGigPosting } from "../src/gigs.ts";

test("a singular writer or copywriter request starts a gig like the counted form", () => {
  expect(isGigCommand("need a writer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a copywriter, remote, $50/hr")).toBe(true);
  expect(isGigCommand("need a freelance writer in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need a writer in Brooklyn, $50/hr")).toMatchObject({
    category: "writing_ops", title: "writer", rateUnit: "hourly", rateMinCents: 5000,
  });
  expect(parseGigPosting("looking for a copywriter, remote, $50/hr")).toMatchObject({
    category: "writing_ops", title: "copywriter", mode: "remote", skills: ["copywriting"],
  });
});

test("counted copywriters read as slots like counted writers", () => {
  expect(isGigCommand("need 2 copywriters in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need two copywriters in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "writing_ops",
  });
});

test("a question about a writer is not a gig command", () => {
  expect(isGigCommand("Do you need a writer?")).toBe(false);
  expect(isGigCommand("need a writer?")).toBe(false);
  expect(isGigCommand("need a server for my website")).toBe(false);
});
