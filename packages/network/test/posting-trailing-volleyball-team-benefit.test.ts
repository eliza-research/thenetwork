import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["volleyball team benefit", "volleyball team benefit program", "volleyball team provided benefit", "volleyball team allowance benefit", "volleyball team stipend benefit", "volleyball team coverage benefit", "volleyball team perk benefit program", "volleyball team access benefit program", "volleyball team benefit provided", "employee volleyball team benefit", "volleyball team benefit program provided", "volleyball team benefits", "volleyball team benefit included", "volleyball team benefit package", "includes volleyball team benefit", "free volleyball team benefit", "volleyball team benefit-program", "volleyball-team benefit-program", "volleyball team benefit plan", "volleyball team benefit offered", "volleyball team benefits program", "volleyball team-benefit", "volleyball-team benefit", "volleyball-team-benefit", "volleyball team-benefit program", "volleyball team benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee volleyball team benefits", "volleyball team benefits included", "volleyball-team benefits", "volleyball team benefits plan", "volleyball team benefits offered", "includes volleyball team benefits", "free volleyball team benefits", "a volleyball team benefit", "the volleyball team benefit", "(volleyball team benefit)", "volleyball team benefit?", "volleyball team benefit:", "volleyball\u2013team benefit", "a volleyball team benefits", "the volleyball team benefits", "free volleyball team benefits program", "includes volleyball team benefit program", "free volleyball team benefit program", "volleyball team benefit available", "volleyball team benefits available", "our volleyball team benefit", "with volleyball team benefit", "volleyball team\u2013benefit", "volleyball team benefit for employees", "volleyball team benefits for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("volleyball team benefit.").must).toEqual(onlySql);
  expect(post("volleyball  team benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
