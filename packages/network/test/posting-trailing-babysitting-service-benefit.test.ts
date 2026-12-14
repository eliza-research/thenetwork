import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["babysitting service benefit", "babysitting service benefit program", "babysitting service provided benefit", "babysitting service allowance benefit", "babysitting service stipend benefit", "babysitting service coverage benefit", "babysitting service perk benefit program", "babysitting service benefit provided", "employee babysitting service benefit", "babysitting service benefits", "babysitting service benefit included", "babysitting service benefit package", "includes babysitting service benefit", "free babysitting service benefit", "babysitting service benefit-program", "babysitting-service benefit-program", "babysitting service benefit plan", "babysitting service benefit offered", "babysitting service benefits program", "babysitting service-benefit", "babysitting-service benefit", "babysitting-service-benefit", "babysitting service-benefit program", "babysitting service benefits package", "employee babysitting service benefits", "babysitting service benefits included", "babysitting-service benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["babysitting service benefits plan", "babysitting service benefits offered", "includes babysitting service benefits", "free babysitting service benefits", "a babysitting service benefit", "the babysitting service benefit", "(babysitting service benefit)", "babysitting service benefit?", "babysitting service benefit:", "babysitting\u2013service benefit", "a babysitting service benefits", "the babysitting service benefits", "free babysitting service benefit program", "babysitting service benefit available", "babysitting service benefits available", "our babysitting service benefit", "with babysitting service benefit", "babysitting service\u2013benefit", "babysitting service benefit for staff", "babysitting service benefits for staff", "babysitting\u2014service benefit", "babysitting service\u2014benefit", "babysitting\u2014service benefits", "babysitting service\u2014benefits", "babysitting\u2013service benefits", "babysitting service\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("babysitting service benefit.").must).toEqual(onlySql);
  expect(post("babysitting  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("child development").must).toEqual([...onlySql, { skill: "child_development", level: 2 }]);
  expect(post("scheduling coordination").must).toEqual([...onlySql, { skill: "scheduling_coordination", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
