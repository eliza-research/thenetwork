import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("sqlite schemas and mariadb queries read as gig skills like react", () => {
  expect(gig("sqlite")).toMatchObject({ category: "dev_design", skills: ["sqlite"] });
  expect(gig("sqlite schemas")).toMatchObject({ category: "dev_design", skills: ["sqlite"] });
  expect(gig("mariadb")).toMatchObject({ category: "dev_design", skills: ["mariadb"] });
  expect(gig("sqlite tables and mariadb queries")).toMatchObject({ category: "dev_design", skills: ["sqlite", "mariadb"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
