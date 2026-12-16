import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("buttercms pages and apostrophecms widgets read as gig skills like react", () => {
  expect(gig("buttercms")).toMatchObject({ category: "dev_design", skills: ["buttercms"] });
  expect(gig("buttercms pages")).toMatchObject({ category: "dev_design", skills: ["buttercms"] });
  expect(gig("apostrophecms")).toMatchObject({ category: "dev_design", skills: ["apostrophecms"] });
  expect(gig("buttercms pages and apostrophecms widgets")).toMatchObject({ category: "dev_design", skills: ["buttercms", "apostrophecms"] });
  expect(gig("need buttercms pages but python is not required")).toMatchObject({ category: "dev_design", skills: ["buttercms"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("buttercms pages not required").category).toBeUndefined();
  expect(gig("buttercms pages not required").skills).toBeUndefined();
  expect(gig("declined apostrophecms widgets").category).toBeUndefined();
  expect(gig("declined apostrophecms widgets").skills).toBeUndefined();
  expect(gig("buttercms pages are not required").category).toBeUndefined();
  expect(gig("buttercms pages are not required").skills).toBeUndefined();
  expect(gig("apostrophecms widgets are not needed").category).toBeUndefined();
  expect(gig("apostrophecms widgets are not needed").skills).toBeUndefined();
  expect(gig("declined the apostrophecms widgets").category).toBeUndefined();
  expect(gig("declined the apostrophecms widgets").skills).toBeUndefined();
  expect(gig("buttercms pages declined").category).toBeUndefined();
  expect(gig("buttercms pages declined").skills).toBeUndefined();
  expect(gig("apostrophecms widgets rejected").category).toBeUndefined();
  expect(gig("apostrophecms widgets rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
