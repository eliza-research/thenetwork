import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("ruby, php, and golang read as gig skills like react", () => {
  expect(gig("ruby developer")).toMatchObject({ category: "dev_design", skills: ["ruby"] });
  expect(gig("php developer").skills).toEqual(["php"]);
  expect(gig("golang developer").skills).toEqual(["golang"]);
  expect(gig("ruby and php developer").skills).toEqual(["ruby", "php"]);
  expect(gig("need php help")).toMatchObject({ category: "dev_design", skills: ["php"] });
  expect(gig("need ruby help")).toMatchObject({ category: "dev_design", skills: ["ruby"] });
  expect(gig("need golang help")).toMatchObject({ category: "dev_design", skills: ["golang"] });
});

test("existing gig skills are unchanged", () => {
  expect(gig("react developer").skills).toEqual(["react"]);
  expect(gig("python developer").skills).toEqual(["python"]);
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr, phpinfo page").skills).toEqual(["photography"]);
});
