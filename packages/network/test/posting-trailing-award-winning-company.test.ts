import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["award-winning company", "award winning team", "industry-leading company", "industry leader", "best place to work", "best places to work"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["market-leading company", "top-rated employer"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("award management").must).toEqual([...onlySql, { skill: "award_management", level: 2 }]);
  expect(post("team leadership").must).toEqual([...onlySql, { skill: "team_leadership", level: 2 }]);
  expect(post("market analysis").must).toEqual([...onlySql, { skill: "market_analysis", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
