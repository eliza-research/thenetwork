import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["uniform service benefit", "uniform service benefit program", "uniform service provided benefit", "uniform service allowance benefit", "uniform service stipend benefit", "uniform service coverage benefit", "uniform service perk benefit program", "uniform service access benefit program", "uniform service benefit provided", "employee uniform service benefit", "uniform service benefit program provided", "uniform service benefits", "uniform service benefit included", "uniform service benefit package", "includes uniform service benefit", "free uniform service benefit", "uniform service benefit-program", "uniform-service benefit-program", "uniform service benefit plan", "uniform service benefit offered", "uniform service benefits program", "uniform service-benefit", "uniform-service benefit", "uniform-service-benefit", "uniform service-benefit program", "uniform service benefits package", "employee uniform service benefits", "uniform service benefits included", "uniform-service benefits", "uniform service benefits plan", "uniform service benefits offered", "includes uniform service benefits", "free uniform service benefits", "a uniform service benefit", "the uniform service benefit", "(uniform service benefit)", "uniform service benefit?", "uniform service benefit:", "uniform\u2013service benefit", "a uniform service benefits", "the uniform service benefits", "free uniform service benefits program", "includes uniform service benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free uniform service benefit program", "uniform service benefit available", "uniform service benefits available", "our uniform service benefit", "with uniform service benefit", "uniform service\u2013benefit", "uniform service benefit for employees", "uniform service benefits for employees", "uniform service benefit for staff", "uniform service benefits for staff", "uniform service benefit for all staff", "uniform service benefits for all staff", "uniform\u2014service benefit", "uniform service\u2014benefit", "uniform\u2014service benefits", "uniform service\u2014benefits", "uniform\u2013service benefits", "uniform service\u2013benefits", "uniform service-benefits", "uniform-service-benefits", "uniform service-benefits program", "uniform-service benefits program", "uniform service benefit for all employees", "uniform service benefits for all employees", "uniform-service benefit program", "uniform-service benefit plan", "uniform-service benefits plan", "uniform service benefit programs", "uniform service benefits programs", "uniform service benefits-program", "uniform\u2013service benefit program", "uniform\u2014service benefit program", "a uniform service benefit program", "the uniform service benefit program", "a uniform service benefits program", "uniform\u2013service\u2013benefit", "uniform\u2013service\u2013benefits", "uniform\u2014service\u2014benefit", "uniform service benefit for team", "uniform service benefits for team", "uniform service benefit for the team", "uniform service benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("uniform service benefit.").must).toEqual(onlySql);
  expect(post("uniform  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
