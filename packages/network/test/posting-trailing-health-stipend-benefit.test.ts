import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["health stipend benefit", "health stipend benefit program", "health stipend provided benefit", "health stipend allowance benefit", "health stipend stipend benefit", "health stipend coverage benefit", "health stipend perk benefit program", "health stipend access benefit program", "health stipend benefit provided", "employee health stipend benefit", "health stipend benefit program provided", "health stipend benefits", "health stipend benefit included", "health stipend benefit package", "includes health stipend benefit", "free health stipend benefit", "health stipend benefit-program", "health-stipend benefit-program", "health stipend benefit plan", "health stipend benefit offered", "health stipend benefits program", "health stipend-benefit", "health-stipend benefit", "health-stipend-benefit", "health stipend-benefit program", "health stipend benefits package", "employee health stipend benefits", "health stipend benefits included", "health-stipend benefits", "health stipend benefits plan"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["health stipend benefits offered", "includes health stipend benefits", "free health stipend benefits", "a health stipend benefit", "the health stipend benefit", "(health stipend benefit)", "health stipend benefit?", "health stipend benefit:", "health stipend benefits program provided", "health\u2013stipend benefit", "a health stipend benefits", "the health stipend benefits", "free health stipend benefits program", "includes health stipend benefit program", "free health stipend benefit program", "health stipend benefit available", "health stipend benefits available", "employee health stipend benefits program", "our health stipend benefit", "with health stipend benefit", "health stipend\u2013benefit", "health stipend benefit for employees", "health stipend benefits for employees", "health stipend benefit for all employees", "health stipend benefit for staff", "health stipend benefits for staff", "health stipend benefit for all staff", "health stipend benefits for all staff", "health\u2014stipend benefit", "health stipend\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("health stipend benefit.").must).toEqual(onlySql);
  expect(post("health  stipend benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
