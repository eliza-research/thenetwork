import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("knex queries and mongoose schemas read as gig skills like react", () => {
  expect(gig("knex")).toMatchObject({ category: "dev_design", skills: ["knex"] });
  expect(gig("knex queries")).toMatchObject({ category: "dev_design", skills: ["knex"] });
  expect(gig("mongoose schemas")).toMatchObject({ category: "dev_design", skills: ["mongoose"] });
  expect(gig("knex migrations and mongoose models")).toMatchObject({ category: "dev_design", skills: ["knex", "mongoose"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("mongoose").skills).toBeUndefined();
});
