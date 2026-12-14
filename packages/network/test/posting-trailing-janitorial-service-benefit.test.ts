import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["janitorial service benefit", "janitorial service benefit program", "janitorial service provided benefit", "janitorial service allowance benefit", "janitorial service stipend benefit", "janitorial service coverage benefit", "janitorial service perk benefit program", "janitorial service benefit provided", "employee janitorial service benefit", "janitorial service benefits", "janitorial service benefit included", "janitorial service benefit package", "includes janitorial service benefit", "free janitorial service benefit", "janitorial service benefit-program", "janitorial-service benefit-program", "janitorial service benefit plan", "janitorial service benefit offered", "janitorial service benefits program", "janitorial service-benefit", "janitorial-service benefit", "janitorial-service-benefit", "janitorial service-benefit program", "janitorial service benefits package", "employee janitorial service benefits", "janitorial service benefits included", "janitorial-service benefits", "janitorial service benefits plan", "janitorial service benefits offered", "includes janitorial service benefits", "free janitorial service benefits", "a janitorial service benefit", "the janitorial service benefit", "(janitorial service benefit)", "janitorial service benefit?", "janitorial service benefit:", "janitorial\u2013service benefit", "a janitorial service benefits", "the janitorial service benefits", "free janitorial service benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free janitorial service benefit program", "janitorial service benefit available", "janitorial service benefits available", "our janitorial service benefit", "with janitorial service benefit", "janitorial service\u2013benefit", "janitorial service benefit for employees", "janitorial service benefit for staff", "janitorial service benefits for staff", "janitorial service benefit for all staff", "janitorial\u2014service benefit", "janitorial service\u2014benefit", "janitorial\u2014service benefits", "janitorial service\u2014benefits", "janitorial\u2013service benefits", "janitorial service\u2013benefits", "janitorial service-benefits", "janitorial-service-benefits", "janitorial service-benefits program", "janitorial-service benefits program", "janitorial service benefit for all employees", "janitorial service benefits for all employees", "janitorial-service benefit program", "janitorial-service benefit plan", "janitorial-service benefits plan", "janitorial service benefit programs", "janitorial service benefits programs", "janitorial service benefits-program", "janitorial\u2013service benefit program", "janitorial\u2014service benefit program", "a janitorial service benefit program", "the janitorial service benefit program", "a janitorial service benefits program", "janitorial\u2013service\u2013benefit", "janitorial\u2013service\u2013benefits", "janitorial\u2014service\u2014benefit", "janitorial service benefit for team", "janitorial service benefits for team", "janitorial service benefit for the team", "janitorial service benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("janitorial service benefit.").must).toEqual(onlySql);
  expect(post("janitorial  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
