import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("powersync buckets and electricsql shapes read as gig skills like react", () => {
  expect(gig("powersync")).toMatchObject({ category: "dev_design", skills: ["powersync"] });
  expect(gig("powersync buckets")).toMatchObject({ category: "dev_design", skills: ["powersync"] });
  expect(gig("electricsql")).toMatchObject({ category: "dev_design", skills: ["electricsql"] });
  expect(gig("powersync buckets and electricsql shapes")).toMatchObject({ category: "dev_design", skills: ["powersync", "electricsql"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("powersync buckets not required").category).toBeUndefined();
  expect(gig("powersync buckets not required").skills).toBeUndefined();
  expect(gig("declined electricsql shapes").category).toBeUndefined();
  expect(gig("declined electricsql shapes").skills).toBeUndefined();
  expect(gig("powersync buckets are not required").category).toBeUndefined();
  expect(gig("powersync buckets are not required").skills).toBeUndefined();
  expect(gig("electricsql shapes are not needed").category).toBeUndefined();
  expect(gig("electricsql shapes are not needed").skills).toBeUndefined();
  expect(gig("declined the electricsql shapes").category).toBeUndefined();
  expect(gig("declined the electricsql shapes").skills).toBeUndefined();
});
