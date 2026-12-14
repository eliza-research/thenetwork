import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["charitable giving benefit", "charitable giving benefit program", "charitable giving provided benefit", "charitable giving allowance benefit", "charitable giving stipend benefit", "charitable giving coverage benefit", "charitable giving perk benefit program", "charitable giving access benefit program", "charitable giving benefit provided", "employee charitable giving benefit", "charitable giving benefits", "charitable giving benefit included", "charitable-giving benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["charitable-giving benefit program", "charitable giving benefit package", "includes charitable giving benefit", "free charitable giving benefit", "charitable giving benefit-program", "charitable-giving benefit-program", "charitable giving-benefit", "charitable-giving-benefit", "charitable giving-benefit program", "charitable giving benefit plan", "charitable giving benefit offered", "charitable giving benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("charitable giving benefit.").must).toEqual(onlySql);
  expect(post("charitable  giving benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
