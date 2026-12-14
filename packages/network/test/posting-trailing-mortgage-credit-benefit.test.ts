import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["mortgage credit benefit", "mortgage credit benefit program", "mortgage credit provided benefit", "mortgage credit allowance benefit", "mortgage credit stipend benefit", "mortgage credit coverage benefit", "mortgage credit perk benefit program", "mortgage credit access benefit program", "mortgage credit benefit provided", "employee mortgage credit benefit", "mortgage credit benefit program provided", "mortgage credit benefits", "mortgage credit benefit included", "mortgage credit benefit package", "includes mortgage credit benefit", "free mortgage credit benefit", "mortgage credit benefit-program", "mortgage-credit benefit-program", "mortgage credit benefit plan", "mortgage credit benefit offered", "mortgage credit benefits program", "mortgage credit-benefit", "mortgage-credit benefit", "mortgage-credit-benefit", "mortgage credit-benefit program", "mortgage credit benefits package", "employee mortgage credit benefits", "mortgage credit benefits included", "mortgage-credit benefits", "mortgage credit benefits plan", "mortgage credit benefits offered", "includes mortgage credit benefits", "free mortgage credit benefits", "a mortgage credit benefit", "the mortgage credit benefit", "(mortgage credit benefit)", "mortgage credit benefit?", "mortgage credit benefit:", "mortgage\u2013credit benefit", "a mortgage credit benefits", "the mortgage credit benefits", "free mortgage credit benefits program", "includes mortgage credit benefit program", "free mortgage credit benefit program", "mortgage credit benefit available", "mortgage credit benefits available", "our mortgage credit benefit", "with mortgage credit benefit", "mortgage credit\u2013benefit", "mortgage credit benefit for employees", "mortgage credit benefits for employees", "mortgage credit benefit for staff", "mortgage credit benefits for staff", "mortgage credit benefit for all staff", "mortgage credit benefits for all staff", "mortgage\u2014credit benefit", "mortgage credit\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["mortgage\u2014credit benefits", "mortgage credit\u2014benefits", "mortgage\u2013credit benefits", "mortgage credit\u2013benefits", "mortgage credit-benefits", "mortgage-credit-benefits", "mortgage credit-benefits program", "mortgage-credit benefits program", "mortgage credit benefit for all employees", "mortgage credit benefits for all employees", "mortgage-credit benefit program", "mortgage-credit benefit plan", "mortgage-credit benefits plan", "mortgage credit benefit programs", "mortgage credit benefits programs", "mortgage credit benefits-program", "mortgage\u2013credit benefit program", "mortgage\u2014credit benefit program", "a mortgage credit benefit program", "the mortgage credit benefit program", "a mortgage credit benefits program", "mortgage\u2013credit\u2013benefit", "mortgage\u2013credit\u2013benefits", "mortgage\u2014credit\u2014benefit", "mortgage credit benefit for team", "mortgage credit benefits for team", "mortgage credit benefit for the team", "mortgage credit benefits for the team", "including mortgage credit benefit", "including mortgage credit benefits", "includes a mortgage credit benefit", "includes the mortgage credit benefit", "including a mortgage credit benefit", "including the mortgage credit benefit", "your mortgage credit benefit", "mortgage credit benefit packages", "mortgage credit benefit plans", "mortgage credit benefits packages", "mortgage credit benefits plans", "mortgage credit benefit for everyone", "mortgage credit benefits for everyone", "mortgage credit benefit for members", "mortgage credit benefit for workers", "mortgage\u2014credit\u2014benefits", "mortgage credit benefit for team members", "mortgage credit benefit for colleagues", "mortgage credit benefits for colleagues", "mortgage credit benefit for teammates", "mortgage credit benefits for teammates", "mortgage credit benefits for workers", "mortgage credit benefit for all workers", "mortgage credit benefit for personnel", "mortgage credit benefits for personnel", "mortgage credit benefits for all workers", "mortgage credit benefits for all members", "mortgage credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("mortgage credit benefit.").must).toEqual(onlySql);
  expect(post("mortgage  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
