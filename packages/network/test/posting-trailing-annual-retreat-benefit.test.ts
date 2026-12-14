import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["annual retreat benefit", "annual retreat benefit program", "annual retreat provided benefit", "annual retreat allowance benefit", "annual retreat stipend benefit", "annual retreat coverage benefit", "annual retreat perk benefit program", "annual retreat access benefit program", "annual retreat benefit provided", "employee annual retreat benefit", "annual retreat benefit program provided", "annual retreat benefits", "annual retreat benefit included", "annual retreat benefit package", "includes annual retreat benefit", "free annual retreat benefit", "annual retreat benefit-program", "annual-retreat benefit-program", "annual retreat benefit plan", "annual retreat benefit offered", "annual retreat benefits program", "annual retreat-benefit", "annual-retreat benefit", "annual-retreat-benefit", "annual retreat-benefit program", "annual retreat benefits package", "employee annual retreat benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["annual retreat benefits included", "annual-retreat benefits", "annual retreat benefits plan", "annual retreat benefits offered", "includes annual retreat benefits", "free annual retreat benefits", "a annual retreat benefit", "the annual retreat benefit", "(annual retreat benefit)", "annual retreat benefit?", "annual retreat benefit:", "annual retreat benefits program provided", "annual\u2013retreat benefit", "a annual retreat benefits", "the annual retreat benefits", "free annual retreat benefits program", "includes annual retreat benefit program", "free annual retreat benefit program", "annual retreat benefit available", "annual retreat benefits available", "employee annual retreat benefits program", "our annual retreat benefit", "with annual retreat benefit", "annual retreat\u2013benefit", "annual retreat benefit for employees", "annual retreat benefits for employees", "annual retreat benefit for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("annual retreat benefit.").must).toEqual(onlySql);
  expect(post("annual  retreat benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
