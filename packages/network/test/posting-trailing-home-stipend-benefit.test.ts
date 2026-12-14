import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["home stipend benefit", "home stipend benefit program", "home stipend provided benefit", "home stipend allowance benefit", "home stipend stipend benefit", "home stipend coverage benefit", "home stipend perk benefit program", "home stipend access benefit program", "home stipend benefit provided", "employee home stipend benefit", "home stipend benefit program provided", "home stipend benefits", "home stipend benefit included", "home stipend benefit package", "includes home stipend benefit", "free home stipend benefit", "home stipend benefit-program", "home-stipend benefit-program", "home stipend benefit plan", "home stipend benefit offered", "home stipend benefits program", "home stipend-benefit", "home-stipend benefit", "home-stipend-benefit", "home stipend-benefit program", "home stipend benefits package", "employee home stipend benefits", "home stipend benefits included", "home-stipend benefits", "home stipend benefits plan", "home stipend benefits offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["includes home stipend benefits", "free home stipend benefits", "a home stipend benefit", "the home stipend benefit", "(home stipend benefit)", "home stipend benefit?", "home stipend benefit:", "home stipend benefits program provided", "home\u2013stipend benefit", "a home stipend benefits", "the home stipend benefits", "free home stipend benefits program", "includes home stipend benefit program", "free home stipend benefit program", "home stipend benefit available", "home stipend benefits available", "employee home stipend benefits program", "our home stipend benefit", "with home stipend benefit", "home stipend\u2013benefit", "home stipend benefit for employees", "home stipend benefits for employees", "home stipend benefit for all employees", "home stipend benefits for all employees", "home stipend benefit for staff", "home stipend benefits for staff", "home stipend benefit for all staff", "home stipend benefits for all staff", "home\u2014stipend benefit", "home stipend\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("home stipend benefit.").must).toEqual(onlySql);
  expect(post("home  stipend benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
