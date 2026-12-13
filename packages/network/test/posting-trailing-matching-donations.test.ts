import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["matching donations", "matching donation", "charity matching", "charitable matching"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["donation match", "donation matching program", "matching gift program", "employer matching gifts"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("fundraising").must).toEqual([...onlySql, { skill: "fundraising", level: 2 }]);
  expect(post("donor relations").must).toEqual([...onlySql, { skill: "donor_relations", level: 2 }]);
  expect(post("grant writing").must).toEqual([...onlySql, { skill: "grant_writing", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
