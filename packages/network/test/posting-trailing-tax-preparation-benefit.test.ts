import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["tax preparation benefit", "tax prep benefit", "tax assistance benefit", "tax filing assistance", "free tax preparation", "tax prep assistance"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["tax filing benefit", "tax preparation assistance"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("tax preparation").must).toEqual([...onlySql, { skill: "tax_preparation", level: 2 }]);
  expect(post("tax accounting").must).toEqual([...onlySql, { skill: "tax_accounting", level: 2 }]);
  expect(post("tax planning").must).toEqual([...onlySql, { skill: "tax_planning", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
