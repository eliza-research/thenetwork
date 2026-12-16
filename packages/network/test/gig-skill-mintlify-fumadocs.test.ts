import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("mintlify docs and fumadocs docs read as gig skills like react", () => {
  expect(gig("mintlify")).toMatchObject({ category: "dev_design", skills: ["mintlify"] });
  expect(gig("mintlify docs")).toMatchObject({ category: "dev_design", skills: ["mintlify"] });
  expect(gig("fumadocs")).toMatchObject({ category: "dev_design", skills: ["fumadocs"] });
  expect(gig("mintlify docs and fumadocs docs")).toMatchObject({ category: "dev_design", skills: ["mintlify", "fumadocs"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("mintlify docs not required").category).toBeUndefined();
  expect(gig("mintlify docs not required").skills).toBeUndefined();
  expect(gig("declined fumadocs docs").category).toBeUndefined();
  expect(gig("declined fumadocs docs").skills).toBeUndefined();
  expect(gig("mintlify docs are not required").category).toBeUndefined();
  expect(gig("mintlify docs are not required").skills).toBeUndefined();
  expect(gig("fumadocs docs are not needed").category).toBeUndefined();
  expect(gig("fumadocs docs are not needed").skills).toBeUndefined();
  expect(gig("declined the fumadocs docs").category).toBeUndefined();
  expect(gig("declined the fumadocs docs").skills).toBeUndefined();
});
