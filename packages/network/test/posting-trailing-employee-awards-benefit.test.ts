import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["employee awards benefit", "employee awards benefit program", "employee awards provided benefit", "employee awards allowance benefit", "employee awards stipend benefit", "employee awards coverage benefit", "employee awards perk benefit program", "employee awards access benefit program", "employee awards benefit provided", "employee employee awards benefit", "employee awards benefit program provided", "employee awards benefits", "employee awards benefit included", "employee awards benefit package", "includes employee awards benefit", "free employee awards benefit", "employee awards benefit-program", "employee-awards benefit-program", "employee awards benefit plan", "employee awards benefit offered", "employee awards benefits program", "employee awards-benefit", "employee-awards benefit", "employee-awards-benefit", "employee awards-benefit program", "employee awards benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee employee awards benefits", "employee awards benefits included", "employee-awards benefits", "employee awards benefits plan", "employee awards benefits offered", "includes employee awards benefits", "free employee awards benefits", "a employee awards benefit", "the employee awards benefit", "(employee awards benefit)", "employee awards benefit?", "employee awards benefit:", "employee\u2013awards benefit", "a employee awards benefits", "the employee awards benefits", "free employee awards benefits program", "includes employee awards benefit program", "free employee awards benefit program", "employee awards benefit available", "employee awards benefits available", "our employee awards benefit", "with employee awards benefit", "employee awards\u2013benefit", "employee awards benefit for employees", "employee awards benefits for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("employee awards benefit.").must).toEqual(onlySql);
  expect(post("employee  awards benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
