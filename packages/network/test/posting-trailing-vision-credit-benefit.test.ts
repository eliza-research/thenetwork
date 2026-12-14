import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["vision credit benefit", "vision credit benefit program", "vision credit provided benefit", "vision credit allowance benefit", "vision credit stipend benefit", "vision credit coverage benefit", "vision credit perk benefit program", "vision credit access benefit program", "vision credit benefit provided", "employee vision credit benefit", "vision credit benefit program provided", "vision credit benefits", "vision credit benefit included", "vision credit benefit package", "includes vision credit benefit", "free vision credit benefit", "vision credit benefit-program", "vision-credit benefit-program", "vision credit benefit plan", "vision credit benefit offered", "vision credit benefits program", "vision credit-benefit", "vision-credit benefit", "vision-credit-benefit", "vision credit-benefit program", "vision credit benefits package", "employee vision credit benefits", "vision credit benefits included", "vision-credit benefits", "vision credit benefits plan", "vision credit benefits offered", "includes vision credit benefits", "free vision credit benefits", "a vision credit benefit", "the vision credit benefit", "(vision credit benefit)", "vision credit benefit?", "vision credit benefit:", "vision credit benefits program provided", "vision\u2013credit benefit", "a vision credit benefits", "the vision credit benefits", "free vision credit benefits program", "includes vision credit benefit program", "free vision credit benefit program", "vision credit benefit available", "vision credit benefits available", "employee vision credit benefits program", "our vision credit benefit", "with vision credit benefit", "vision credit\u2013benefit", "vision credit benefit for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["vision credit benefits for employees", "vision credit benefit for all employees", "vision credit benefits for all employees", "vision credit benefit for staff", "vision credit benefits for staff", "vision credit benefit for all staff", "vision credit benefits for all staff", "vision\u2014credit benefit", "vision credit\u2014benefit", "vision\u2014credit benefits", "vision credit\u2014benefits", "vision\u2013credit benefits", "vision credit\u2013benefits", "vision credit-benefits", "vision-credit-benefits", "vision credit-benefits program", "vision-credit benefits program", "vision-credit benefit program", "vision-credit benefit plan", "vision-credit benefits plan", "vision credit benefit programs", "vision credit benefits programs", "vision credit benefits-program", "vision\u2013credit benefit program", "vision\u2014credit benefit program", "a vision credit benefit program", "the vision credit benefit program", "a vision credit benefits program", "vision\u2013credit\u2013benefit", "vision\u2013credit\u2013benefits", "vision\u2014credit\u2014benefit", "vision credit benefit for team", "vision credit benefits for team", "vision credit benefit for the team", "vision credit benefits for the team", "including vision credit benefit", "including vision credit benefits", "includes a vision credit benefit", "includes the vision credit benefit", "including a vision credit benefit", "including the vision credit benefit", "your vision credit benefit", "vision credit benefit packages", "vision credit benefit plans", "vision credit benefits packages", "vision credit benefits plans", "vision credit benefit for everyone", "vision credit benefits for everyone", "vision credit benefit for members", "vision credit benefit for workers", "vision\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("vision credit benefit.").must).toEqual(onlySql);
  expect(post("vision  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
