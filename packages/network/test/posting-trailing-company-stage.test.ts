import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["well-funded startup", "early-stage startup", "series a startup", "series b company", "fortune 500 company"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["profitable company", "growing company", "publicly traded company", "family-owned business", "veteran-owned business", "small team", "growing team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("startup operations").must).toEqual([...onlySql, { skill: "startup_operations", level: 2 }]);
  expect(post("team leadership").must).toEqual([...onlySql, { skill: "team_leadership", level: 2 }]);
  expect(post("business development").must).toEqual([...onlySql, { skill: "business_development", level: 2 }]);
  expect(post("fortune 500 sales").must).toEqual([...onlySql, { skill: "fortune_500_sales", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
