import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("umbraco templates and craftcms entries read as gig skills like react", () => {
  expect(gig("umbraco")).toMatchObject({ category: "dev_design", skills: ["umbraco"] });
  expect(gig("umbraco templates")).toMatchObject({ category: "dev_design", skills: ["umbraco"] });
  expect(gig("craftcms")).toMatchObject({ category: "dev_design", skills: ["craftcms"] });
  expect(gig("umbraco templates and craftcms entries")).toMatchObject({ category: "dev_design", skills: ["umbraco", "craftcms"] });
  expect(gig("need umbraco templates but python is not required")).toMatchObject({ category: "dev_design", skills: ["umbraco"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("umbraco templates not required").category).toBeUndefined();
  expect(gig("umbraco templates not required").skills).toBeUndefined();
  expect(gig("declined craftcms entries").category).toBeUndefined();
  expect(gig("declined craftcms entries").skills).toBeUndefined();
  expect(gig("umbraco templates are not required").category).toBeUndefined();
  expect(gig("umbraco templates are not required").skills).toBeUndefined();
  expect(gig("craftcms entries are not needed").category).toBeUndefined();
  expect(gig("craftcms entries are not needed").skills).toBeUndefined();
  expect(gig("declined the craftcms entries").category).toBeUndefined();
  expect(gig("declined the craftcms entries").skills).toBeUndefined();
  expect(gig("umbraco templates declined").category).toBeUndefined();
  expect(gig("umbraco templates declined").skills).toBeUndefined();
  expect(gig("craftcms entries rejected").category).toBeUndefined();
  expect(gig("craftcms entries rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
