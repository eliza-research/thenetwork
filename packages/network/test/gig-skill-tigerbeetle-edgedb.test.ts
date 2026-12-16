import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("tigerbeetle accounts and edgedb schemas read as gig skills like react", () => {
  expect(gig("tigerbeetle")).toMatchObject({ category: "dev_design", skills: ["tigerbeetle"] });
  expect(gig("tigerbeetle accounts")).toMatchObject({ category: "dev_design", skills: ["tigerbeetle"] });
  expect(gig("edgedb")).toMatchObject({ category: "dev_design", skills: ["edgedb"] });
  expect(gig("tigerbeetle transfers and edgedb schemas")).toMatchObject({ category: "dev_design", skills: ["tigerbeetle", "edgedb"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("tigerbeetle accounts not required").category).toBeUndefined();
  expect(gig("tigerbeetle accounts not required").skills).toBeUndefined();
  expect(gig("declined edgedb schemas").category).toBeUndefined();
  expect(gig("declined edgedb schemas").skills).toBeUndefined();
  expect(gig("tigerbeetle accounts are not required").category).toBeUndefined();
  expect(gig("tigerbeetle accounts are not required").skills).toBeUndefined();
  expect(gig("edgedb schemas are not needed").category).toBeUndefined();
  expect(gig("edgedb schemas are not needed").skills).toBeUndefined();
  expect(gig("declined the edgedb schemas").category).toBeUndefined();
  expect(gig("declined the edgedb schemas").skills).toBeUndefined();
});
