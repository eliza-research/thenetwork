import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("statamic entries and kirbycms pages read as gig skills like react", () => {
  expect(gig("statamic")).toMatchObject({ category: "dev_design", skills: ["statamic"] });
  expect(gig("statamic entries")).toMatchObject({ category: "dev_design", skills: ["statamic"] });
  expect(gig("kirbycms")).toMatchObject({ category: "dev_design", skills: ["kirbycms"] });
  expect(gig("statamic entries and kirbycms pages")).toMatchObject({ category: "dev_design", skills: ["statamic", "kirbycms"] });
  expect(gig("need statamic entries but python is not required")).toMatchObject({ category: "dev_design", skills: ["statamic"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("statamic entries not required").category).toBeUndefined();
  expect(gig("statamic entries not required").skills).toBeUndefined();
  expect(gig("declined kirbycms pages").category).toBeUndefined();
  expect(gig("declined kirbycms pages").skills).toBeUndefined();
  expect(gig("statamic entries are not required").category).toBeUndefined();
  expect(gig("statamic entries are not required").skills).toBeUndefined();
  expect(gig("kirbycms pages are not needed").category).toBeUndefined();
  expect(gig("kirbycms pages are not needed").skills).toBeUndefined();
  expect(gig("declined the kirbycms pages").category).toBeUndefined();
  expect(gig("declined the kirbycms pages").skills).toBeUndefined();
  expect(gig("statamic entries declined").category).toBeUndefined();
  expect(gig("statamic entries declined").skills).toBeUndefined();
  expect(gig("kirbycms pages rejected").category).toBeUndefined();
  expect(gig("kirbycms pages rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("statamic entries not necessary").category).toBeUndefined();
  expect(gig("statamic entries not necessary").skills).toBeUndefined();
  expect(gig("kirbycms pages are unnecessary").category).toBeUndefined();
  expect(gig("kirbycms pages are unnecessary").skills).toBeUndefined();
  expect(gig("statamic entries will not be needed").category).toBeUndefined();
  expect(gig("statamic entries will not be needed").skills).toBeUndefined();
  expect(gig("kirbycms pages won't be needed").category).toBeUndefined();
  expect(gig("kirbycms pages won't be needed").skills).toBeUndefined();
  expect(gig("statamic entries, not required").category).toBeUndefined();
  expect(gig("statamic entries, not required").skills).toBeUndefined();
  expect(gig("kirbycms pages; not needed").category).toBeUndefined();
  expect(gig("kirbycms pages; not needed").skills).toBeUndefined();
  expect(gig("statamic entries and kirbycms pages are not required").category).toBeUndefined();
  expect(gig("statamic entries and kirbycms pages are not required").skills).toBeUndefined();
  expect(gig("kirbycms pages and statamic entries are not needed").category).toBeUndefined();
  expect(gig("kirbycms pages and statamic entries are not needed").skills).toBeUndefined();
  expect(gig("need statamic entries but python is not necessary")).toMatchObject({ category: "dev_design", skills: ["statamic"] });
  expect(gig("need statamic entries but kirbycms pages is not required")).toMatchObject({ category: "dev_design", skills: ["statamic"] });
});
