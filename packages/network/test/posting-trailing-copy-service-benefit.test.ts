import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["copy service benefit", "copy service benefit program", "copy service provided benefit", "copy service allowance benefit", "copy service stipend benefit", "copy service coverage benefit", "copy service perk benefit program", "copy service access benefit program", "copy service benefit provided", "employee copy service benefit", "copy service benefit program provided", "copy service benefits", "copy service benefit included", "copy service benefit package", "includes copy service benefit", "free copy service benefit", "copy service benefit-program", "copy-service benefit-program", "copy service benefit plan", "copy service benefit offered", "copy service benefits program", "copy service-benefit", "copy-service benefit", "copy-service-benefit", "copy service-benefit program", "copy service benefits package", "employee copy service benefits", "copy service benefits included", "copy-service benefits", "copy service benefits plan", "copy service benefits offered", "includes copy service benefits", "free copy service benefits", "a copy service benefit", "the copy service benefit", "(copy service benefit)", "copy service benefit?", "copy service benefit:", "copy service benefits program provided", "copy\u2013service benefit", "a copy service benefits", "the copy service benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free copy service benefits program", "includes copy service benefit program", "free copy service benefit program", "copy service benefit available", "copy service benefits available", "employee copy service benefits program", "our copy service benefit", "with copy service benefit", "copy service\u2013benefit", "copy service benefit for employees", "copy service benefits for employees", "copy service benefit for all employees", "copy service benefits for all employees", "copy service benefit for staff", "copy service benefits for staff", "copy service benefit for all staff", "copy service benefits for all staff", "copy\u2014service benefit", "copy service\u2014benefit", "copy\u2014service benefits", "copy service\u2014benefits", "copy\u2013service benefits", "copy service\u2013benefits", "copy service-benefits", "copy-service-benefits", "copy service-benefits program", "copy-service benefits program", "copy-service benefit program", "copy-service benefit plan", "copy-service benefits plan", "copy service benefit programs", "copy service benefits programs", "copy service benefits-program", "copy\u2013service benefit program", "copy\u2014service benefit program", "a copy service benefit program", "the copy service benefit program", "a copy service benefits program", "copy\u2013service\u2013benefit", "copy\u2013service\u2013benefits", "copy\u2014service\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("copy service benefit.").must).toEqual(onlySql);
  expect(post("copy  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
