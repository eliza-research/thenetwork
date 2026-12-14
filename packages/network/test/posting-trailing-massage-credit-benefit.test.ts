import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["massage credit benefit", "massage credit benefit program", "massage credit provided benefit", "massage credit allowance benefit", "massage credit stipend benefit", "massage credit coverage benefit", "massage credit perk benefit program", "massage credit access benefit program", "massage credit benefit provided", "employee massage credit benefit", "massage credit benefit program provided", "massage credit benefits", "massage credit benefit included", "massage credit benefit package", "includes massage credit benefit", "free massage credit benefit", "massage credit benefit-program", "massage-credit benefit-program", "massage credit benefit plan", "massage credit benefit offered", "massage credit benefits program", "massage credit-benefit", "massage-credit benefit", "massage-credit-benefit", "massage credit-benefit program", "massage credit benefits package", "employee massage credit benefits", "massage credit benefits included", "massage-credit benefits", "massage credit benefits plan", "massage credit benefits offered", "includes massage credit benefits", "free massage credit benefits", "a massage credit benefit", "the massage credit benefit", "(massage credit benefit)", "massage credit benefit?", "massage credit benefit:", "massage credit benefits program provided", "massage\u2013credit benefit", "a massage credit benefits", "the massage credit benefits", "free massage credit benefits program", "includes massage credit benefit program", "free massage credit benefit program", "massage credit benefit available", "massage credit benefits available", "employee massage credit benefits program", "our massage credit benefit", "with massage credit benefit", "massage credit\u2013benefit", "massage credit benefit for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["massage credit benefits for employees", "massage credit benefit for all employees", "massage credit benefit for staff", "massage credit benefits for staff", "massage credit benefit for all staff", "massage credit benefits for all staff", "massage\u2014credit benefit", "massage credit\u2014benefit", "massage\u2014credit benefits", "massage credit\u2014benefits", "massage\u2013credit benefits", "massage credit\u2013benefits", "massage credit-benefits", "massage-credit-benefits", "massage credit-benefits program", "massage-credit benefits program", "massage credit benefits for all employees", "massage-credit benefit program", "massage-credit benefit plan", "massage-credit benefits plan", "massage credit benefit programs", "massage credit benefits programs", "massage credit benefits-program", "massage\u2013credit benefit program", "massage\u2014credit benefit program", "a massage credit benefit program", "the massage credit benefit program", "a massage credit benefits program", "massage\u2013credit\u2013benefit", "massage\u2013credit\u2013benefits", "massage\u2014credit\u2014benefit", "massage credit benefit for team", "massage credit benefits for team", "massage credit benefit for the team", "massage credit benefits for the team", "including massage credit benefit", "including massage credit benefits", "includes a massage credit benefit", "includes the massage credit benefit", "including a massage credit benefit", "including the massage credit benefit", "your massage credit benefit", "massage credit benefit packages", "massage credit benefit plans", "massage credit benefits packages", "massage credit benefits plans", "massage credit benefit for everyone", "massage credit benefits for everyone", "massage credit benefit for members", "massage credit benefit for workers", "massage\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("massage credit benefit.").must).toEqual(onlySql);
  expect(post("massage  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
