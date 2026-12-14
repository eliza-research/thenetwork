import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["doorman service benefit", "doorman service benefit program", "doorman service provided benefit", "doorman service allowance benefit", "doorman service stipend benefit", "doorman service coverage benefit", "doorman service perk benefit program", "doorman service access benefit program", "doorman service benefit provided", "employee doorman service benefit", "doorman service benefit program provided", "doorman service benefits", "doorman service benefit included", "doorman service benefit package", "includes doorman service benefit", "free doorman service benefit", "doorman service benefit-program", "doorman-service benefit-program", "doorman service benefit plan", "doorman service benefit offered", "doorman service benefits program", "doorman service-benefit", "doorman-service benefit", "doorman-service-benefit", "doorman service-benefit program", "doorman service benefits package", "employee doorman service benefits", "doorman service benefits included", "doorman-service benefits", "doorman service benefits plan", "doorman service benefits offered", "includes doorman service benefits", "free doorman service benefits", "a doorman service benefit", "the doorman service benefit", "(doorman service benefit)", "doorman service benefit?", "doorman service benefit:", "doorman\u2013service benefit", "a doorman service benefits", "the doorman service benefits", "free doorman service benefits program", "includes doorman service benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free doorman service benefit program", "doorman service benefit available", "doorman service benefits available", "our doorman service benefit", "with doorman service benefit", "doorman service\u2013benefit", "doorman service benefit for employees", "doorman service benefits for employees", "doorman service benefit for staff", "doorman service benefits for staff", "doorman service benefit for all staff", "doorman service benefits for all staff", "doorman\u2014service benefit", "doorman service\u2014benefit", "doorman\u2014service benefits", "doorman service\u2014benefits", "doorman\u2013service benefits", "doorman service\u2013benefits", "doorman service-benefits", "doorman-service-benefits", "doorman service-benefits program", "doorman-service benefits program", "doorman service benefit for all employees", "doorman service benefits for all employees", "doorman-service benefit program", "doorman-service benefit plan", "doorman-service benefits plan", "doorman service benefit programs", "doorman service benefits programs", "doorman service benefits-program", "doorman\u2013service benefit program", "doorman\u2014service benefit program", "a doorman service benefit program", "the doorman service benefit program", "a doorman service benefits program", "doorman\u2013service\u2013benefit", "doorman\u2013service\u2013benefits", "doorman\u2014service\u2014benefit", "doorman service benefit for team", "doorman service benefits for team", "doorman service benefit for the team", "doorman service benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("doorman service benefit.").must).toEqual(onlySql);
  expect(post("doorman  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
