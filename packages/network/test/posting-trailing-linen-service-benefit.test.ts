import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["linen service benefit", "linen service benefit program", "linen service provided benefit", "linen service allowance benefit", "linen service stipend benefit", "linen service coverage benefit", "linen service perk benefit program", "linen service access benefit program", "linen service benefit provided", "employee linen service benefit", "linen service benefit program provided", "linen service benefits", "linen service benefit included", "linen service benefit package", "includes linen service benefit", "free linen service benefit", "linen service benefit-program", "linen-service benefit-program", "linen service benefit plan", "linen service benefit offered", "linen service benefits program", "linen service-benefit", "linen-service benefit", "linen-service-benefit", "linen service-benefit program", "linen service benefits package", "employee linen service benefits", "linen service benefits included", "linen-service benefits", "linen service benefits plan", "linen service benefits offered", "includes linen service benefits", "free linen service benefits", "a linen service benefit", "the linen service benefit", "(linen service benefit)", "linen service benefit?", "linen service benefit:", "linen service benefits program provided", "linen\u2013service benefit", "a linen service benefits", "the linen service benefits", "free linen service benefits program", "includes linen service benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free linen service benefit program", "linen service benefit available", "linen service benefits available", "employee linen service benefits program", "our linen service benefit", "with linen service benefit", "linen service\u2013benefit", "linen service benefit for employees", "linen service benefits for employees", "linen service benefit for all employees", "linen service benefits for all employees", "linen service benefit for staff", "linen service benefits for staff", "linen service benefit for all staff", "linen service benefits for all staff", "linen\u2014service benefit", "linen service\u2014benefit", "linen\u2014service benefits", "linen service\u2014benefits", "linen\u2013service benefits", "linen service\u2013benefits", "linen service-benefits", "linen-service-benefits", "linen service-benefits program", "linen-service benefits program", "linen-service benefit program", "linen-service benefit plan", "linen-service benefits plan", "linen service benefit programs", "linen service benefits programs", "linen service benefits-program", "linen\u2013service benefit program", "linen\u2014service benefit program", "a linen service benefit program", "the linen service benefit program", "a linen service benefits program", "linen\u2013service\u2013benefit", "linen\u2013service\u2013benefits", "linen\u2014service\u2014benefit", "linen service benefit for team", "linen service benefits for team", "linen service benefit for the team", "linen service benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("linen service benefit.").must).toEqual(onlySql);
  expect(post("linen  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
