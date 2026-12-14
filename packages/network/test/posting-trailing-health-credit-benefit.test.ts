import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["health credit benefit", "health credit benefit program", "health credit provided benefit", "health credit allowance benefit", "health credit stipend benefit", "health credit coverage benefit", "health credit perk benefit program", "health credit access benefit program", "health credit benefit provided", "employee health credit benefit", "health credit benefit program provided", "health credit benefits", "health credit benefit included", "health credit benefit package", "includes health credit benefit", "free health credit benefit", "health credit benefit-program", "health-credit benefit-program", "health credit benefit plan", "health credit benefit offered", "health credit benefits program", "health credit-benefit", "health-credit benefit", "health-credit-benefit", "health credit-benefit program", "health credit benefits package", "employee health credit benefits", "health credit benefits included", "health-credit benefits", "health credit benefits plan", "health credit benefits offered", "includes health credit benefits", "free health credit benefits", "a health credit benefit", "the health credit benefit", "(health credit benefit)", "health credit benefit?", "health credit benefit:", "health credit benefits program provided", "health\u2013credit benefit", "a health credit benefits", "the health credit benefits", "free health credit benefits program", "includes health credit benefit program", "free health credit benefit program", "health credit benefit available", "health credit benefits available", "employee health credit benefits program", "our health credit benefit", "with health credit benefit", "health credit\u2013benefit", "health credit benefit for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["health credit benefits for employees", "health credit benefit for all employees", "health credit benefits for all employees", "health credit benefit for staff", "health credit benefits for staff", "health credit benefit for all staff", "health credit benefits for all staff", "health\u2014credit benefit", "health credit\u2014benefit", "health\u2014credit benefits", "health credit\u2014benefits", "health\u2013credit benefits", "health credit\u2013benefits", "health credit-benefits", "health-credit-benefits", "health credit-benefits program", "health-credit benefits program", "health-credit benefit program", "health-credit benefit plan", "health-credit benefits plan", "health credit benefit programs", "health credit benefits programs", "health credit benefits-program", "health\u2013credit benefit program", "health\u2014credit benefit program", "a health credit benefit program", "the health credit benefit program", "a health credit benefits program", "health\u2013credit\u2013benefit", "health\u2013credit\u2013benefits", "health\u2014credit\u2014benefit", "health credit benefit for team", "health credit benefits for team", "health credit benefit for the team", "health credit benefits for the team", "including health credit benefit", "including health credit benefits", "includes a health credit benefit", "includes the health credit benefit", "including a health credit benefit", "including the health credit benefit", "your health credit benefit", "health credit benefit packages", "health credit benefit plans", "health credit benefits packages", "health credit benefits plans", "health credit benefit for everyone", "health credit benefits for everyone", "health credit benefit for members", "health credit benefit for workers", "health\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("health credit benefit.").must).toEqual(onlySql);
  expect(post("health  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
