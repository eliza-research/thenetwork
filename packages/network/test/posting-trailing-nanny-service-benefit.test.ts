import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["nanny service benefit", "nanny service benefit program", "nanny service provided benefit", "nanny service allowance benefit", "nanny service stipend benefit", "nanny service coverage benefit", "nanny service perk benefit program", "nanny service access benefit program", "nanny service benefit provided", "employee nanny service benefit", "nanny service benefit program provided", "nanny service benefits", "nanny service benefit included", "nanny service benefit package", "includes nanny service benefit", "free nanny service benefit", "nanny service benefit-program", "nanny-service benefit-program", "nanny service benefit plan", "nanny service benefit offered", "nanny service benefits program", "nanny service-benefit", "nanny-service benefit", "nanny-service-benefit", "nanny service-benefit program", "nanny service benefits package", "employee nanny service benefits", "nanny service benefits included", "nanny-service benefits", "nanny service benefits plan", "nanny service benefits offered", "includes nanny service benefits", "free nanny service benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a nanny service benefit", "the nanny service benefit", "(nanny service benefit)", "nanny service benefit?", "nanny service benefit:", "nanny service benefits program provided", "nanny\u2013service benefit", "a nanny service benefits", "the nanny service benefits", "free nanny service benefits program", "includes nanny service benefit program", "free nanny service benefit program", "nanny service benefit available", "nanny service benefits available", "employee nanny service benefits program", "our nanny service benefit", "with nanny service benefit", "nanny service\u2013benefit", "nanny service benefit for employees", "nanny service benefits for employees", "nanny service benefit for all employees", "nanny service benefits for all employees", "nanny service benefit for staff", "nanny service benefits for staff", "nanny service benefit for all staff", "nanny service benefits for all staff", "nanny\u2014service benefit", "nanny service\u2014benefit", "nanny\u2014service benefits", "nanny service\u2014benefits", "nanny\u2013service benefits", "nanny service\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("nanny service benefit.").must).toEqual(onlySql);
  expect(post("nanny  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("child development").must).toEqual([...onlySql, { skill: "child_development", level: 2 }]);
  expect(post("scheduling coordination").must).toEqual([...onlySql, { skill: "scheduling_coordination", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
