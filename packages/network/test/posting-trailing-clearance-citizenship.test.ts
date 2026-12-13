import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clearance clause is not a must-have skill", () => {
  for (const tail of ["security clearance required", "security clearance", "secret clearance",
    "top secret clearance", "public trust clearance", "active clearance required"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("a trailing citizenship clause is not a must-have skill", () => {
  for (const tail of ["us citizenship required",
    "us citizen required", "permanent resident required", "green card required"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("clearance, citizenship and security skills survive", () => {
  expect(post("clearance processing").must)
    .toEqual([...onlySql, { skill: "clearance_processing", level: 2 }]);
  expect(post("citizenship education").must)
    .toEqual([...onlySql, { skill: "citizenship_education", level: 2 }]);
  expect(post("security awareness").must)
    .toEqual([...onlySql, { skill: "security_awareness", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
