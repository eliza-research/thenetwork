import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["health program benefit", "health program benefit program", "health program provided benefit", "health program allowance benefit", "health program stipend benefit", "health program coverage benefit", "health program perk benefit program", "health program access benefit program", "health program benefit provided", "employee health program benefit", "health program benefit program provided", "health program benefits", "health program benefit included", "health program benefit package", "includes health program benefit", "free health program benefit", "health program benefit-program", "health-program benefit-program", "health program benefit plan", "health program benefit offered", "health program benefits program", "health program-benefit", "health-program benefit", "health-program-benefit", "health program-benefit program", "health program benefits package", "employee health program benefits", "health program benefits included", "health-program benefits", "health program benefits plan"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["health program benefits offered", "includes health program benefits", "free health program benefits", "a health program benefit", "the health program benefit", "(health program benefit)", "health program benefit?", "health program benefit:", "health program benefits program provided", "health\u2013program benefit", "a health program benefits", "the health program benefits", "free health program benefits program", "includes health program benefit program", "free health program benefit program", "health program benefit available", "health program benefits available", "employee health program benefits program", "our health program benefit", "with health program benefit", "health program\u2013benefit", "health program benefit for employees", "health program benefits for employees", "health program benefit for all employees", "health program benefit for staff", "health program benefits for staff", "health program benefit for all staff", "health program benefits for all staff", "health\u2014program benefit", "health program\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("health program benefit.").must).toEqual(onlySql);
  expect(post("health  program benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
