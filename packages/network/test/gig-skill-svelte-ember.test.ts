import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("svelte and ember read as gig skills like react", () => {
  expect(gig("svelte developer")).toMatchObject({ category: "dev_design", skills: ["svelte"] });
  expect(gig("ember developer").skills).toEqual(["ember"]);
  expect(gig("svelte and ember developer").skills).toEqual(["svelte", "ember"]);
  expect(gig("svelte engineer")).toMatchObject({ category: "dev_design", skills: ["svelte"] });
  expect(gig("ember engineer")).toMatchObject({ category: "dev_design", skills: ["ember"] });
});

test("existing gig skills are unchanged", () => {
  expect(gig("react developer").skills).toEqual(["react"]);
  expect(gig("python developer").skills).toEqual(["python"]);
  expect(parseGigPosting("post a gig: need a photographer in Brooklyn, $50/hr, glowing embers").skills).toEqual(["photography"]);
});
