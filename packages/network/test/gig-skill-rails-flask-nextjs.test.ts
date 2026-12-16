import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("ruby on rails, flask, and nextjs read as gig skills like react, without the word developer", () => {
  expect(gig("ruby on rails")).toMatchObject({ category: "dev_design", skills: ["rails"] });
  expect(gig("flask api")).toMatchObject({ category: "dev_design", skills: ["flask"] });
  expect(gig("nextjs")).toMatchObject({ category: "dev_design", skills: ["nextjs"] });
  expect(gig("next.js").skills).toEqual(["nextjs"]);
});

test("existing gig skills and payment rails are unchanged", () => {
  expect(gig("react developer").skills).toEqual(["react"]);
  expect(gig("payment rails").skills).toBeUndefined();
});
