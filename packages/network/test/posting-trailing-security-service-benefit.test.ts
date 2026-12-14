import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["security service benefit", "security service benefit program", "security service provided benefit", "security service allowance benefit", "security service stipend benefit", "security service coverage benefit", "security service perk benefit program", "security service access benefit program", "security service benefit provided", "employee security service benefit", "security service benefits", "security service benefit included", "security service benefit package", "includes security service benefit", "free security service benefit", "security service benefit-program", "security-service benefit-program", "security service benefit plan", "security service benefit offered", "security service benefits program", "security service-benefit", "security-service benefit", "security-service-benefit", "security service-benefit program", "security service benefits package", "employee security service benefits", "security service benefits included", "security-service benefits", "security service benefits plan", "security service benefits offered", "includes security service benefits", "free security service benefits", "a security service benefit", "the security service benefit", "(security service benefit)", "security service benefit?", "security service benefit:", "security\u2013service benefit", "a security service benefits", "the security service benefits", "free security service benefits program", "free security service benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["security service benefit available", "security service benefits available", "our security service benefit", "with security service benefit", "security service\u2013benefit", "security service benefit for employees", "security service benefits for employees", "security service benefit for staff", "security service benefits for staff", "security service benefit for all staff", "security service benefits for all staff", "security\u2014service benefit", "security service\u2014benefit", "security\u2014service benefits", "security service\u2014benefits", "security\u2013service benefits", "security service\u2013benefits", "security service-benefits", "security-service-benefits", "security service-benefits program", "security-service benefits program", "security service benefit for all employees", "security service benefits for all employees", "security-service benefit program", "security-service benefit plan", "security-service benefits plan", "security service benefit programs", "security service benefits programs", "security service benefits-program", "security\u2013service benefit program", "security\u2014service benefit program", "a security service benefit program", "the security service benefit program", "a security service benefits program", "security\u2013service\u2013benefit", "security\u2013service\u2013benefits", "security\u2014service\u2014benefit", "security service benefit for team", "security service benefits for team", "security service benefit for the team", "security service benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("security service benefit.").must).toEqual(onlySql);
  expect(post("security  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
