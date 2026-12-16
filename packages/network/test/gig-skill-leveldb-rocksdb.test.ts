import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";

const gig = (role: string) => parseGigPosting("post a gig: " + role + " in Brooklyn, $50/hr");

test("leveldb stores and rocksdb databases read as gig skills like react", () => {
  expect(gig("leveldb")).toMatchObject({ category: "dev_design", skills: ["leveldb"] });
  expect(gig("leveldb stores")).toMatchObject({ category: "dev_design", skills: ["leveldb"] });
  expect(gig("rocksdb")).toMatchObject({ category: "dev_design", skills: ["rocksdb"] });
  expect(gig("leveldb databases and rocksdb clusters")).toMatchObject({ category: "dev_design", skills: ["leveldb", "rocksdb"] });
});

test("declined requirements and existing gig skills are unchanged", () => {
  expect(gig("react")).toMatchObject({ category: "dev_design", skills: ["react"] });
  expect(gig("leveldb stores not required").category).toBeUndefined();
  expect(gig("leveldb stores not required").skills).toBeUndefined();
  expect(gig("declined rocksdb databases").category).toBeUndefined();
  expect(gig("declined rocksdb databases").skills).toBeUndefined();
});
