import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("ravendb indexes and pouchdb databases read as gig skills like react", () => {
  expect(gig("ravendb")).toMatchObject({ category: "dev_design", skills: ["ravendb"] });
  expect(gig("ravendb indexes")).toMatchObject({ category: "dev_design", skills: ["ravendb"] });
  expect(gig("pouchdb")).toMatchObject({ category: "dev_design", skills: ["pouchdb"] });
  expect(gig("ravendb clusters and pouchdb databases")).toMatchObject({ category: "dev_design", skills: ["ravendb", "pouchdb"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("ravendb indexes not required").category).toBeUndefined();
  expect(gig("ravendb indexes not required").skills).toBeUndefined();
  expect(gig("rejected pouchdb databases").category).toBeUndefined();
  expect(gig("rejected pouchdb databases").skills).toBeUndefined();
});
