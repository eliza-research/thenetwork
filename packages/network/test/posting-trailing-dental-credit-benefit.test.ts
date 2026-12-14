import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["dental credit benefit", "dental credit benefit program", "dental credit provided benefit", "dental credit allowance benefit", "dental credit stipend benefit", "dental credit coverage benefit", "dental credit perk benefit program", "dental credit access benefit program", "dental credit benefit provided", "employee dental credit benefit", "dental credit benefit program provided", "dental credit benefits", "dental credit benefit included", "dental credit benefit package", "includes dental credit benefit", "free dental credit benefit", "dental credit benefit-program", "dental-credit benefit-program", "dental credit benefit plan", "dental credit benefit offered", "dental credit benefits program", "dental credit-benefit", "dental-credit benefit", "dental-credit-benefit", "dental credit-benefit program", "dental credit benefits package", "employee dental credit benefits", "dental credit benefits included", "dental-credit benefits", "dental credit benefits plan", "dental credit benefits offered", "includes dental credit benefits", "free dental credit benefits", "a dental credit benefit", "the dental credit benefit", "(dental credit benefit)", "dental credit benefit?", "dental credit benefit:", "dental credit benefits program provided", "dental\u2013credit benefit", "a dental credit benefits", "the dental credit benefits", "free dental credit benefits program", "includes dental credit benefit program", "free dental credit benefit program", "dental credit benefit available", "dental credit benefits available", "employee dental credit benefits program", "our dental credit benefit", "with dental credit benefit", "dental credit\u2013benefit", "dental credit benefit for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["dental credit benefits for employees", "dental credit benefit for all employees", "dental credit benefits for all employees", "dental credit benefit for staff", "dental credit benefits for staff", "dental credit benefit for all staff", "dental credit benefits for all staff", "dental\u2014credit benefit", "dental credit\u2014benefit", "dental\u2014credit benefits", "dental credit\u2014benefits", "dental\u2013credit benefits", "dental credit\u2013benefits", "dental credit-benefits", "dental-credit-benefits", "dental credit-benefits program", "dental-credit benefits program", "dental-credit benefit program", "dental-credit benefit plan", "dental-credit benefits plan", "dental credit benefit programs", "dental credit benefits programs", "dental credit benefits-program", "dental\u2013credit benefit program", "dental\u2014credit benefit program", "a dental credit benefit program", "the dental credit benefit program", "a dental credit benefits program", "dental\u2013credit\u2013benefit", "dental\u2013credit\u2013benefits", "dental\u2014credit\u2014benefit", "dental credit benefit for team", "dental credit benefits for team", "dental credit benefit for the team", "dental credit benefits for the team", "including dental credit benefit", "including dental credit benefits", "includes a dental credit benefit", "includes the dental credit benefit", "including a dental credit benefit", "including the dental credit benefit", "your dental credit benefit", "dental credit benefit packages", "dental credit benefit plans", "dental credit benefits packages", "dental credit benefits plans", "dental credit benefit for everyone", "dental credit benefits for everyone", "dental credit benefit for members", "dental credit benefit for workers", "dental\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("dental credit benefit.").must).toEqual(onlySql);
  expect(post("dental  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
