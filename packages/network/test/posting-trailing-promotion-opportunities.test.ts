import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["promotion opportunities", "promotional opportunities", "opportunities for promotion", "clear promotion path", "promotion pathway", "opportunities for advancement"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["clear promotion pathway", "promotion paths", "promotion path"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("promotion planning").must).toEqual([...onlySql, { skill: "promotion_planning", level: 2 }]);
  expect(post("sales promotion").must).toEqual([...onlySql, { skill: "sales_promotion", level: 2 }]);
  expect(post("career coaching").must).toEqual([...onlySql, { skill: "career_coaching", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
