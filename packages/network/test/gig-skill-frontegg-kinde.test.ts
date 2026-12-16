import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("frontegg tenants and kinde organizations read as gig skills like react", () => {
  expect(gig("frontegg")).toMatchObject({ category: "dev_design", skills: ["frontegg"] });
  expect(gig("frontegg tenants")).toMatchObject({ category: "dev_design", skills: ["frontegg"] });
  expect(gig("kinde")).toMatchObject({ category: "dev_design", skills: ["kinde"] });
  expect(gig("frontegg users and kinde organizations")).toMatchObject({ category: "dev_design", skills: ["frontegg", "kinde"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("frontegg tenants not required").category).toBeUndefined();
  expect(gig("frontegg tenants not required").skills).toBeUndefined();
  expect(gig("declined kinde organizations").category).toBeUndefined();
  expect(gig("declined kinde organizations").skills).toBeUndefined();
});
