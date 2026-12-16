import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("typeorm entities and sequelize models read as gig skills like react", () => {
  expect(gig("typeorm")).toMatchObject({ category: "dev_design", skills: ["typeorm"] });
  expect(gig("typeorm entities")).toMatchObject({ category: "dev_design", skills: ["typeorm"] });
  expect(gig("sequelize")).toMatchObject({ category: "dev_design", skills: ["sequelize"] });
  expect(gig("typeorm migrations and sequelize models")).toMatchObject({ category: "dev_design", skills: ["typeorm", "sequelize"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
