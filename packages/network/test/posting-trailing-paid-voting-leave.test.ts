import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["paid voting leave", "voting time off", "election day off", "paid election day"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["paid election day off", "paid time off to vote", "voting leave provided", "paid voting time off"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("civic engagement").must).toEqual([...onlySql, { skill: "civic_engagement", level: 2 }]);
  expect(post("voter registration").must).toEqual([...onlySql, { skill: "voter_registration", level: 2 }]);
  expect(post("public policy").must).toEqual([...onlySql, { skill: "public_policy", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
