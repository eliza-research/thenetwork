import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("lmdb databases and typegoose schemas read as gig skills like react", () => {
  expect(gig("lmdb")).toMatchObject({ category: "dev_design", skills: ["lmdb"] });
  expect(gig("lmdb databases")).toMatchObject({ category: "dev_design", skills: ["lmdb"] });
  expect(gig("typegoose")).toMatchObject({ category: "dev_design", skills: ["typegoose"] });
  expect(gig("lmdb stores and typegoose models")).toMatchObject({ category: "dev_design", skills: ["lmdb", "typegoose"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("lmdb databases not required").category).toBeUndefined();
  expect(gig("lmdb databases not required").skills).toBeUndefined();
  expect(gig("rejected typegoose schemas").category).toBeUndefined();
  expect(gig("rejected typegoose schemas").skills).toBeUndefined();
});
