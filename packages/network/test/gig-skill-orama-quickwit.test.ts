import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("orama indexes and quickwit indexes read as gig skills like react", () => {
  expect(gig("orama")).toMatchObject({ category: "dev_design", skills: ["orama"] });
  expect(gig("orama indexes")).toMatchObject({ category: "dev_design", skills: ["orama"] });
  expect(gig("quickwit")).toMatchObject({ category: "dev_design", skills: ["quickwit"] });
  expect(gig("orama indexes and quickwit indexes")).toMatchObject({ category: "dev_design", skills: ["orama", "quickwit"] });
  expect(gig("need orama indexes but python is not required")).toMatchObject({ category: "dev_design", skills: ["orama"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("orama indexes not required").category).toBeUndefined();
  expect(gig("orama indexes not required").skills).toBeUndefined();
  expect(gig("declined quickwit indexes").category).toBeUndefined();
  expect(gig("declined quickwit indexes").skills).toBeUndefined();
  expect(gig("orama indexes are not required").category).toBeUndefined();
  expect(gig("orama indexes are not required").skills).toBeUndefined();
  expect(gig("quickwit indexes are not needed").category).toBeUndefined();
  expect(gig("quickwit indexes are not needed").skills).toBeUndefined();
  expect(gig("declined the quickwit indexes").category).toBeUndefined();
  expect(gig("declined the quickwit indexes").skills).toBeUndefined();
  expect(gig("orama indexes declined").category).toBeUndefined();
  expect(gig("orama indexes declined").skills).toBeUndefined();
  expect(gig("quickwit indexes rejected").category).toBeUndefined();
  expect(gig("quickwit indexes rejected").skills).toBeUndefined();
  expect(gig("need react but python is not required")).toMatchObject({ category: "dev_design", skills: ["react"] });
});
