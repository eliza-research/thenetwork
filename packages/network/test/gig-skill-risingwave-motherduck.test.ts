import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("risingwave streams and motherduck databases read as gig skills like react", () => {
  expect(gig("risingwave")).toMatchObject({ category: "dev_design", skills: ["risingwave"] });
  expect(gig("risingwave streams")).toMatchObject({ category: "dev_design", skills: ["risingwave"] });
  expect(gig("motherduck")).toMatchObject({ category: "dev_design", skills: ["motherduck"] });
  expect(gig("risingwave streams and motherduck databases")).toMatchObject({ category: "dev_design", skills: ["risingwave", "motherduck"] });
  expect(gig("need risingwave streams but python is not required")).toMatchObject({ category: "dev_design", skills: ["risingwave"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("risingwave streams not required").category).toBeUndefined();
  expect(gig("risingwave streams not required").skills).toBeUndefined();
  expect(gig("declined motherduck databases").category).toBeUndefined();
  expect(gig("declined motherduck databases").skills).toBeUndefined();
  expect(gig("risingwave streams are not required").category).toBeUndefined();
  expect(gig("risingwave streams are not required").skills).toBeUndefined();
  expect(gig("motherduck databases are not needed").category).toBeUndefined();
  expect(gig("motherduck databases are not needed").skills).toBeUndefined();
  expect(gig("declined the motherduck databases").category).toBeUndefined();
  expect(gig("declined the motherduck databases").skills).toBeUndefined();
  expect(gig("risingwave streams declined").category).toBeUndefined();
  expect(gig("risingwave streams declined").skills).toBeUndefined();
  expect(gig("motherduck databases rejected").category).toBeUndefined();
  expect(gig("motherduck databases rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
