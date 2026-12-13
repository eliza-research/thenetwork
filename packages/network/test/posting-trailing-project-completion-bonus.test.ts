import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["completion bonus", "completion bonuses", "project completion bonus", "contract completion bonus", "project bonus", "project bonuses"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["project completion bonuses", "contract completion bonuses"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("project management").must).toEqual([...onlySql, { skill: "project_management", level: 2 }]);
  expect(post("contract management").must).toEqual([...onlySql, { skill: "contract_management", level: 2 }]);
  expect(post("bonus administration").must).toEqual([...onlySql, { skill: "bonus_administration", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
