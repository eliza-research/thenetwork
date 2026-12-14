import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["breakfast service benefit", "breakfast service benefit program", "breakfast service provided benefit", "breakfast service allowance benefit", "breakfast service stipend benefit", "breakfast service coverage benefit", "breakfast service perk benefit program", "breakfast service access benefit program", "breakfast service benefit provided", "employee breakfast service benefit", "breakfast service benefits", "breakfast service benefit included", "breakfast service benefit package", "includes breakfast service benefit", "free breakfast service benefit", "breakfast service benefit-program", "breakfast-service benefit-program", "breakfast service benefit plan", "breakfast service benefit offered", "breakfast service benefits program", "breakfast service-benefit", "breakfast-service benefit", "breakfast-service-benefit", "breakfast service-benefit program", "breakfast service benefits package", "employee breakfast service benefits", "breakfast service benefits included", "breakfast-service benefits", "breakfast service benefits plan", "breakfast service benefits offered", "includes breakfast service benefits", "breakfast-service benefit program", "breakfast-service benefit plan", "breakfast-service benefits plan", "breakfast service benefit programs", "breakfast service benefits programs", "breakfast service benefits-program", "breakfast\u2013service benefit program", "breakfast\u2014service benefit program", "a breakfast service benefit program", "the breakfast service benefit program", "a breakfast service benefits program", "breakfast\u2013service\u2013benefit", "breakfast\u2013service\u2013benefits", "breakfast\u2014service\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free breakfast service benefits", "a breakfast service benefit", "the breakfast service benefit", "(breakfast service benefit)", "breakfast service benefit?", "breakfast service benefit:", "breakfast\u2013service benefit", "a breakfast service benefits", "the breakfast service benefits", "free breakfast service benefits program", "free breakfast service benefit program", "breakfast service benefit available", "breakfast service benefits available", "our breakfast service benefit", "with breakfast service benefit", "breakfast service\u2013benefit", "breakfast service benefit for employees", "breakfast service benefits for employees", "breakfast service benefit for staff", "breakfast service benefits for staff", "breakfast service benefit for all staff", "breakfast service benefits for all staff", "breakfast\u2014service benefit", "breakfast service\u2014benefit", "breakfast\u2014service benefits", "breakfast service\u2014benefits", "breakfast\u2013service benefits", "breakfast service\u2013benefits", "breakfast service-benefits", "breakfast-service-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("breakfast service benefit.").must).toEqual(onlySql);
  expect(post("breakfast  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
