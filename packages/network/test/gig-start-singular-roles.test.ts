import { expect, test } from "vitest";
import { isGigCommand } from "../src/gigs.ts";

test("a singular counted role starts a gig like its counted form", () => {
  for (const role of ["cleaner", "painter", "writer", "editor", "carpenter", "electrician", "plumber"]) {
    expect(isGigCommand("need a " + role + " in Brooklyn, $50/hr"), role).toBe(true);
    expect(isGigCommand("looking for a " + role + " in Brooklyn, $50/hr"), role).toBe(true);
    expect(isGigCommand("need 2 " + role + "s in Brooklyn, $50/hr"), role).toBe(true);
  }
  expect(isGigCommand("need an editor in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("seeking a carpenter in Brooklyn, $50/hr")).toBe(true);
});

test("existing gig starts and questions are unchanged", () => {
  expect(isGigCommand("need a photographer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("post a gig: need a photographer in Brooklyn, $50/hr")).toBe(true);
  expect(isGigCommand("need a cleaner in Brooklyn, $50/hr?")).toBe(false);
});

test("an uncounted server request keeps its routing, a counted one starts a gig", () => {
  expect(isGigCommand("need a server for my website")).toBe(false);
  expect(isGigCommand("need 2 servers in Brooklyn, $50/hr")).toBe(true);
});
