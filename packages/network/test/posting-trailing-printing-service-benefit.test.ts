import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["printing service benefit", "printing service benefit program", "printing service provided benefit", "printing service allowance benefit", "printing service stipend benefit", "printing service coverage benefit", "printing service perk benefit program", "printing service access benefit program", "printing service benefit provided", "employee printing service benefit", "printing service benefits", "printing service benefit included", "printing service benefit package", "includes printing service benefit", "free printing service benefit", "printing service benefit-program", "printing-service benefit-program", "printing service benefit plan", "printing service benefit offered", "printing service benefits program", "printing service-benefit", "printing-service benefit", "printing-service-benefit", "printing service-benefit program", "printing service benefits package", "employee printing service benefits", "printing service benefits included", "printing-service benefits", "printing service benefits plan", "printing service benefits offered", "includes printing service benefits", "free printing service benefits", "a printing service benefit", "the printing service benefit", "(printing service benefit)", "printing service benefit?", "printing service benefit:", "printing\u2013service benefit", "a printing service benefits", "the printing service benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free printing service benefits program", "free printing service benefit program", "printing service benefit available", "printing service benefits available", "our printing service benefit", "with printing service benefit", "printing service\u2013benefit", "printing service benefit for employees", "printing service benefits for employees", "printing service benefit for staff", "printing service benefits for staff", "printing service benefit for all staff", "printing service benefits for all staff", "printing\u2014service benefit", "printing service\u2014benefit", "printing\u2014service benefits", "printing service\u2014benefits", "printing\u2013service benefits", "printing service\u2013benefits", "printing service-benefits", "printing-service-benefits", "printing service-benefits program", "printing-service benefits program", "printing service benefit for all employees", "printing service benefits for all employees", "printing-service benefit program", "printing-service benefit plan", "printing-service benefits plan", "printing service benefit programs", "printing service benefits programs", "printing service benefits-program", "printing\u2013service benefit program", "printing\u2014service benefit program", "a printing service benefit program", "the printing service benefit program", "a printing service benefits program", "printing\u2013service\u2013benefit", "printing\u2013service\u2013benefits", "printing\u2014service\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("printing service benefit.").must).toEqual(onlySql);
  expect(post("printing  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
