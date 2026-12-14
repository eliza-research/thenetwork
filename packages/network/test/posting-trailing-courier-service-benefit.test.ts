import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["courier service benefit", "courier service benefit program", "courier service provided benefit", "courier service allowance benefit", "courier service stipend benefit", "courier service coverage benefit", "courier service perk benefit program", "courier service access benefit program", "courier service benefit provided", "employee courier service benefit", "courier service benefit program provided", "courier service benefits", "courier service benefit included", "courier service benefit package", "includes courier service benefit", "free courier service benefit", "courier service benefit-program", "courier-service benefit-program", "courier service benefit plan", "courier service benefit offered", "courier service benefits program", "courier service-benefit", "courier-service benefit", "courier-service-benefit", "courier service-benefit program", "courier service benefits package", "employee courier service benefits", "courier service benefits included", "courier-service benefits", "courier service benefits plan", "courier service benefits offered", "includes courier service benefits", "free courier service benefits", "a courier service benefit", "the courier service benefit", "(courier service benefit)", "courier service benefit?", "courier service benefit:", "courier\u2013service benefit", "a courier service benefits", "the courier service benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free courier service benefits program", "includes courier service benefit program", "free courier service benefit program", "courier service benefit available", "courier service benefits available", "our courier service benefit", "with courier service benefit", "courier service\u2013benefit", "courier service benefit for employees", "courier service benefits for employees", "courier service benefit for staff", "courier service benefits for staff", "courier service benefit for all staff", "courier service benefits for all staff", "courier\u2014service benefit", "courier service\u2014benefit", "courier\u2014service benefits", "courier service\u2014benefits", "courier\u2013service benefits", "courier service\u2013benefits", "courier service-benefits", "courier-service-benefits", "courier service-benefits program", "courier-service benefits program", "courier service benefit for all employees", "courier service benefits for all employees", "courier-service benefit program", "courier-service benefit plan", "courier-service benefits plan", "courier service benefit programs", "courier service benefits programs", "courier service benefits-program", "courier\u2013service benefit program", "courier\u2014service benefit program", "a courier service benefit program", "the courier service benefit program", "a courier service benefits program", "courier\u2013service\u2013benefit", "courier\u2013service\u2013benefits", "courier\u2014service\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("courier service benefit.").must).toEqual(onlySql);
  expect(post("courier  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
