import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("swift developer and dotnet read as gig skills like react", () => {
  expect(gig("swift developer")).toMatchObject({ category: "dev_design", skills: ["swift"] });
  expect(gig("swift ios")).toMatchObject({ category: "dev_design", skills: ["swift"] });
  expect(gig("dotnet")).toMatchObject({ category: "dev_design", skills: ["dotnet"] });
  expect(gig("asp.net")).toMatchObject({ category: "dev_design", skills: ["dotnet"] });
  expect(gig(".net")).toMatchObject({ category: "dev_design", skills: ["dotnet"] });
  expect(gig(".NET developer")).toMatchObject({ category: "dev_design", skills: ["dotnet"] });
});

test("existing gig skills and ambiguous words are unchanged", () => {
  expect(gig("react developer").skills).toEqual(["react"]);
  expect(gig("a swift delivery driver").skills).toBeUndefined();
  expect(gig("help with the example.net domain").skills).toBeUndefined();
  expect(gig("help with the example.net domain").category).not.toBe("dev_design");
});
