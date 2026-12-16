import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("convex functions and instantdb schemas read as gig skills like react", () => {
  expect(gig("convex functions")).toMatchObject({ category: "dev_design", skills: ["convex"] });
  expect(gig("convex queries")).toMatchObject({ category: "dev_design", skills: ["convex"] });
  expect(gig("instantdb")).toMatchObject({ category: "dev_design", skills: ["instantdb"] });
  expect(gig("convex mutations and instantdb schemas")).toMatchObject({ category: "dev_design", skills: ["convex", "instantdb"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("convex").category).toBeUndefined();
  expect(gig("convex").skills).toBeUndefined();
  expect(gig("convex functions not required").category).toBeUndefined();
  expect(gig("convex functions not required").skills).toBeUndefined();
  expect(gig("rejected instantdb schemas").category).toBeUndefined();
  expect(gig("rejected instantdb schemas").skills).toBeUndefined();
  expect(gig("instantdb schemas are not required").category).toBeUndefined();
  expect(gig("instantdb schemas are not required").skills).toBeUndefined();
  expect(gig("convex functions are not needed").category).toBeUndefined();
  expect(gig("convex functions are not needed").skills).toBeUndefined();
  expect(gig("declined the instantdb schemas").category).toBeUndefined();
  expect(gig("declined the instantdb schemas").skills).toBeUndefined();
});
