import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("datocms models and caisy blueprints read as gig skills like react", () => {
  expect(gig("datocms")).toMatchObject({ category: "dev_design", skills: ["datocms"] });
  expect(gig("datocms models")).toMatchObject({ category: "dev_design", skills: ["datocms"] });
  expect(gig("caisy")).toMatchObject({ category: "dev_design", skills: ["caisy"] });
  expect(gig("datocms models and caisy blueprints")).toMatchObject({ category: "dev_design", skills: ["datocms", "caisy"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("datocms models not required").category).toBeUndefined();
  expect(gig("datocms models not required").skills).toBeUndefined();
  expect(gig("declined caisy blueprints").category).toBeUndefined();
  expect(gig("declined caisy blueprints").skills).toBeUndefined();
  expect(gig("datocms models are not required").category).toBeUndefined();
  expect(gig("datocms models are not required").skills).toBeUndefined();
  expect(gig("caisy blueprints are not needed").category).toBeUndefined();
  expect(gig("caisy blueprints are not needed").skills).toBeUndefined();
  expect(gig("declined the caisy blueprints").category).toBeUndefined();
  expect(gig("declined the caisy blueprints").skills).toBeUndefined();
});
