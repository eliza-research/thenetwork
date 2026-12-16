import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("dexie databases and watermelondb schemas read as gig skills like react", () => {
  expect(gig("dexie")).toMatchObject({ category: "dev_design", skills: ["dexie"] });
  expect(gig("dexie databases")).toMatchObject({ category: "dev_design", skills: ["dexie"] });
  expect(gig("watermelondb")).toMatchObject({ category: "dev_design", skills: ["watermelondb"] });
  expect(gig("dexie tables and watermelondb schemas")).toMatchObject({ category: "dev_design", skills: ["dexie", "watermelondb"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("dexie databases not required").category).toBeUndefined();
  expect(gig("dexie databases not required").skills).toBeUndefined();
  expect(gig("declined watermelondb schemas").category).toBeUndefined();
  expect(gig("declined watermelondb schemas").skills).toBeUndefined();
  expect(gig("dexie databases are not required").category).toBeUndefined();
  expect(gig("dexie databases are not required").skills).toBeUndefined();
  expect(gig("watermelondb schemas are not required").category).toBeUndefined();
  expect(gig("watermelondb schemas are not required").skills).toBeUndefined();
  expect(gig("declined the watermelondb schemas").category).toBeUndefined();
  expect(gig("declined the watermelondb schemas").skills).toBeUndefined();
});
