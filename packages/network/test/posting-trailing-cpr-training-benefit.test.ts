import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["cpr training benefit", "cpr training benefit program", "cpr training provided benefit", "cpr training allowance benefit", "cpr training stipend benefit", "cpr training coverage benefit", "cpr training perk benefit program", "cpr training access benefit program", "cpr training benefit provided", "employee cpr training benefit", "cpr training benefit program provided", "cpr training benefits", "cpr training benefit included", "cpr training benefit package", "includes cpr training benefit", "free cpr training benefit", "cpr training benefit-program", "cpr-training benefit-program", "cpr training benefit plan", "cpr training benefit offered", "cpr training benefits program", "cpr training-benefit", "cpr-training benefit", "cpr-training-benefit", "cpr training-benefit program", "cpr training benefits package", "employee cpr training benefits", "cpr training benefits included", "cpr-training benefits", "cpr training benefits plan", "cpr training benefits offered", "includes cpr training benefits", "free cpr training benefits", "a cpr training benefit", "the cpr training benefit", "(cpr training benefit)", "cpr training benefit?", "cpr training benefit:", "cpr training benefits program provided", "cpr\u2013training benefit", "a cpr training benefits", "the cpr training benefits", "free cpr training benefits program", "includes cpr training benefit program", "free cpr training benefit program", "cpr training benefit available", "cpr training benefits available", "employee cpr training benefits program", "our cpr training benefit", "with cpr training benefit", "cpr training\u2013benefit", "cpr training benefit for employees", "cpr training benefits for employees", "cpr training benefit for all employees", "cpr training benefits for all employees", "cpr training benefit for staff", "cpr training benefits for staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["cpr training benefit for all staff", "cpr training benefits for all staff", "cpr\u2014training benefit", "cpr training\u2014benefit", "cpr\u2014training benefits", "cpr training\u2014benefits", "cpr\u2013training benefits", "cpr training\u2013benefits", "cpr training-benefits", "cpr-training-benefits", "cpr training-benefits program", "cpr-training benefits program", "cpr-training benefit program", "cpr-training benefit plan", "cpr-training benefits plan", "cpr training benefit programs", "cpr training benefits programs", "cpr training benefits-program", "cpr\u2013training benefit program", "cpr\u2014training benefit program", "a cpr training benefit program", "the cpr training benefit program", "a cpr training benefits program", "cpr\u2013training\u2013benefit", "cpr\u2013training\u2013benefits", "cpr\u2014training\u2014benefit", "cpr training benefit for team", "cpr training benefits for team", "cpr training benefit for the team", "cpr training benefits for the team", "including cpr training benefit", "including cpr training benefits", "includes a cpr training benefit", "includes the cpr training benefit", "including a cpr training benefit", "including the cpr training benefit", "your cpr training benefit", "cpr training benefit packages", "cpr training benefit plans", "cpr training benefits packages", "cpr training benefits plans", "cpr training benefit for everyone", "cpr training benefits for everyone", "cpr training benefit for members", "cpr training benefit for workers", "cpr\u2014training\u2014benefits", "cpr training benefit for team members", "cpr training benefits for team members", "cpr training benefit for colleagues", "cpr training benefits for colleagues", "cpr training benefit for teammates", "cpr training benefits for teammates", "cpr training benefits for workers", "cpr training benefit for all workers", "cpr training benefit for personnel", "cpr training benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("cpr training benefit.").must).toEqual(onlySql);
  expect(post("cpr  training benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
