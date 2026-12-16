import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("waterline models and pocketbase collections read as gig skills like react", () => {
  expect(gig("waterline models")).toMatchObject({ category: "dev_design", skills: ["waterline"] });
  expect(gig("waterline schemas")).toMatchObject({ category: "dev_design", skills: ["waterline"] });
  expect(gig("pocketbase")).toMatchObject({ category: "dev_design", skills: ["pocketbase"] });
  expect(gig("waterline queries and pocketbase collections")).toMatchObject({ category: "dev_design", skills: ["waterline", "pocketbase"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("waterline").category).toBeUndefined();
  expect(gig("waterline").skills).toBeUndefined();
  expect(gig("waterline models not required").category).toBeUndefined();
  expect(gig("waterline models not required").skills).toBeUndefined();
  expect(gig("declined pocketbase collections").category).toBeUndefined();
  expect(gig("declined pocketbase collections").skills).toBeUndefined();
});
