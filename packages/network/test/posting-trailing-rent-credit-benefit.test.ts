import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["rent credit benefit", "rent credit benefit program", "rent credit provided benefit", "rent credit allowance benefit", "rent credit stipend benefit", "rent credit coverage benefit", "rent credit perk benefit program", "rent credit access benefit program", "rent credit benefit provided", "employee rent credit benefit", "rent credit benefit program provided", "rent credit benefits", "rent credit benefit included", "rent credit benefit package", "includes rent credit benefit", "free rent credit benefit", "rent credit benefit-program", "rent-credit benefit-program", "rent credit benefit plan", "rent credit benefit offered", "rent credit benefits program", "rent credit-benefit", "rent-credit benefit", "rent-credit-benefit", "rent credit-benefit program", "rent credit benefits package", "employee rent credit benefits", "rent credit benefits included", "rent-credit benefits", "rent credit benefits plan", "rent credit benefits offered", "includes rent credit benefits", "free rent credit benefits", "a rent credit benefit", "the rent credit benefit", "(rent credit benefit)", "rent credit benefit?", "rent credit benefit:", "rent credit benefits program provided", "rent\u2013credit benefit", "a rent credit benefits", "the rent credit benefits", "free rent credit benefits program", "includes rent credit benefit program", "free rent credit benefit program", "rent credit benefit available", "rent credit benefits available", "employee rent credit benefits program", "our rent credit benefit", "with rent credit benefit", "rent credit\u2013benefit", "rent credit benefit for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["rent credit benefits for employees", "rent credit benefit for all employees", "rent credit benefits for all employees", "rent credit benefit for staff", "rent credit benefits for staff", "rent credit benefit for all staff", "rent credit benefits for all staff", "rent\u2014credit benefit", "rent credit\u2014benefit", "rent\u2014credit benefits", "rent credit\u2014benefits", "rent\u2013credit benefits", "rent credit\u2013benefits", "rent credit-benefits", "rent-credit-benefits", "rent credit-benefits program", "rent-credit benefits program", "rent-credit benefit program", "rent-credit benefit plan", "rent-credit benefits plan", "rent credit benefit programs", "rent credit benefits programs", "rent credit benefits-program", "rent\u2013credit benefit program", "rent\u2014credit benefit program", "a rent credit benefit program", "the rent credit benefit program", "a rent credit benefits program", "rent\u2013credit\u2013benefit", "rent\u2013credit\u2013benefits", "rent\u2014credit\u2014benefit", "rent credit benefit for team", "rent credit benefits for team", "rent credit benefit for the team", "rent credit benefits for the team", "including rent credit benefit", "including rent credit benefits", "includes a rent credit benefit", "includes the rent credit benefit", "including a rent credit benefit", "including the rent credit benefit", "your rent credit benefit", "rent credit benefit packages", "rent credit benefit plans", "rent credit benefits packages", "rent credit benefits plans", "rent credit benefit for everyone", "rent credit benefits for everyone", "rent credit benefit for members", "rent credit benefit for workers", "rent\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("rent credit benefit.").must).toEqual(onlySql);
  expect(post("rent  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
