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

test("a singular counted role starts a gig like its counted form", () => {
  expect(isGigCommand("need an editor in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a freelance editor in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a cleaner in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("looking for a painter in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a carpenter in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need an electrician in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a plumber in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("need an editor in Brooklyn, $50/hr")).toMatchObject({
    category: "writing_ops", title: "editor", rateUnit: "hourly", rateMinCents: 5000,
  });
  expect(parseGigPosting("looking for a painter in Brooklyn, $50/hr")).toMatchObject({
    category: "labor_moving", title: "painter",
  });
  expect(parseGigPosting("need a cleaner in Brooklyn, $50/hr")).toMatchObject({ title: "cleaner" });
  expect(parseGigPosting("need a carpenter in Brooklyn, $50/hr")).toMatchObject({ title: "carpenter" });
});

test("counted editors, cleaners, painters and carpenters read as slots", () => {
  expect(isGigCommand("need 2 editors in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 cleaners in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 painters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 carpenters in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 electricians in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need 2 plumbers in Brooklyn, $50/hr")).toBe(true);
  expect(parseGigPosting("post a gig: need two editors in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "writing_ops",
  });
  expect(parseGigPosting("need 2 painters in Brooklyn, $50/hr")).toMatchObject({
    slots: 2, category: "labor_moving",
  });
});

test("a question about a writer is not a gig command", () => {
  expect(isGigCommand("Do you need a writer?")).toBe(false);
  expect(isGigCommand("need a writer?")).toBe(false);
  expect(isGigCommand("need an editor?")).toBe(false);
  expect(isGigCommand("Do you need a cleaner?")).toBe(false);
  expect(isGigCommand("need a server for my website")).toBe(false);
});
