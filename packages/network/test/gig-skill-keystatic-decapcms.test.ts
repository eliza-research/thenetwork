import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("keystatic collections and decapcms entries read as gig skills like react", () => {
  expect(gig("keystatic")).toMatchObject({ category: "dev_design", skills: ["keystatic"] });
  expect(gig("keystatic collections")).toMatchObject({ category: "dev_design", skills: ["keystatic"] });
  expect(gig("decapcms")).toMatchObject({ category: "dev_design", skills: ["decapcms"] });
  expect(gig("keystatic collections and decapcms entries")).toMatchObject({ category: "dev_design", skills: ["keystatic", "decapcms"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("keystatic collections not required").category).toBeUndefined();
  expect(gig("keystatic collections not required").skills).toBeUndefined();
  expect(gig("declined decapcms entries").category).toBeUndefined();
  expect(gig("declined decapcms entries").skills).toBeUndefined();
  expect(gig("keystatic collections are not required").category).toBeUndefined();
  expect(gig("keystatic collections are not required").skills).toBeUndefined();
  expect(gig("decapcms entries are not needed").category).toBeUndefined();
  expect(gig("decapcms entries are not needed").skills).toBeUndefined();
  expect(gig("declined the decapcms entries").category).toBeUndefined();
  expect(gig("declined the decapcms entries").skills).toBeUndefined();
});
