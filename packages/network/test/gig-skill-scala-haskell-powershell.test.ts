import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("scala, haskell, and powershell read as gig skills like react, without the word developer", () => {
  expect(gig("scala")).toMatchObject({ category: "dev_design", skills: ["scala"] });
  expect(gig("haskell")).toMatchObject({ category: "dev_design", skills: ["haskell"] });
  expect(gig("powershell")).toMatchObject({ category: "dev_design", skills: ["powershell"] });
  expect(gig("scala and haskell")).toMatchObject({ category: "dev_design", skills: ["scala", "haskell"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react developer").skills).toEqual(["react"]);
  expect(gig("python developer").skills).toEqual(["python"]);
});
