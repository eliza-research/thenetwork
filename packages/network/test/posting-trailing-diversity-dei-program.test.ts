import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["diversity program", "dei program", "inclusion initiatives", "dei programs"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["inclusion program", "diversity initiatives", "dei initiatives", "diverse workplace"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("diversity recruiting").must).toEqual([...onlySql, { skill: "diversity_recruiting", level: 2 }]);
  expect(post("talent sourcing").must).toEqual([...onlySql, { skill: "talent_sourcing", level: 2 }]);
  expect(post("organizational development").must).toEqual([...onlySql, { skill: "organizational_development", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

test("review follow-up forms", () => {
  for (const tail of ["inclusion initiatives"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
  expect(post("diversity training").must).toEqual([...onlySql, { skill: "diversity_training", level: 2 }]);
  expect(post("dei training").must).toEqual([...onlySql, { skill: "dei_training", level: 2 }]);
});
