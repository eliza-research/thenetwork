import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("xata tables and rxdb collections read as gig skills like react", () => {
  expect(gig("xata")).toMatchObject({ category: "dev_design", skills: ["xata"] });
  expect(gig("xata tables")).toMatchObject({ category: "dev_design", skills: ["xata"] });
  expect(gig("rxdb")).toMatchObject({ category: "dev_design", skills: ["rxdb"] });
  expect(gig("xata tables and rxdb collections")).toMatchObject({ category: "dev_design", skills: ["xata", "rxdb"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("xata tables not required").category).toBeUndefined();
  expect(gig("xata tables not required").skills).toBeUndefined();
  expect(gig("declined rxdb collections").category).toBeUndefined();
  expect(gig("declined rxdb collections").skills).toBeUndefined();
  expect(gig("xata tables are not required").category).toBeUndefined();
  expect(gig("xata tables are not required").skills).toBeUndefined();
  expect(gig("rxdb collections are not needed").category).toBeUndefined();
  expect(gig("rxdb collections are not needed").skills).toBeUndefined();
  expect(gig("declined the rxdb collections").category).toBeUndefined();
  expect(gig("declined the rxdb collections").skills).toBeUndefined();
});
