import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["housing credit benefit", "housing credit benefit program", "housing credit provided benefit", "housing credit allowance benefit", "housing credit stipend benefit", "housing credit coverage benefit", "housing credit perk benefit program", "housing credit access benefit program", "housing credit benefit provided", "employee housing credit benefit", "housing credit benefit program provided", "housing credit benefits", "housing credit benefit included", "housing credit benefit package", "includes housing credit benefit", "free housing credit benefit", "housing credit benefit-program", "housing-credit benefit-program", "housing credit benefit plan", "housing credit benefit offered", "housing credit benefits program", "housing credit-benefit", "housing-credit benefit", "housing-credit-benefit", "housing credit-benefit program", "housing credit benefits package", "employee housing credit benefits", "housing credit benefits included", "housing-credit benefits", "housing credit benefits plan", "housing credit benefits offered", "includes housing credit benefits", "free housing credit benefits", "a housing credit benefit", "the housing credit benefit", "(housing credit benefit)", "housing credit benefit?", "housing credit benefit:", "housing credit benefits program provided", "housing\u2013credit benefit", "a housing credit benefits", "the housing credit benefits", "free housing credit benefits program", "includes housing credit benefit program", "free housing credit benefit program", "housing credit benefit available", "housing credit benefits available", "employee housing credit benefits program", "our housing credit benefit", "with housing credit benefit", "housing credit\u2013benefit", "housing credit benefit for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["housing credit benefits for employees", "housing credit benefit for all employees", "housing credit benefit for staff", "housing credit benefits for staff", "housing credit benefit for all staff", "housing credit benefits for all staff", "housing\u2014credit benefit", "housing credit\u2014benefit", "housing\u2014credit benefits", "housing credit\u2014benefits", "housing\u2013credit benefits", "housing credit\u2013benefits", "housing credit-benefits", "housing-credit-benefits", "housing credit-benefits program", "housing-credit benefits program", "housing credit benefits for all employees", "housing-credit benefit program", "housing-credit benefit plan", "housing-credit benefits plan", "housing credit benefit programs", "housing credit benefits programs", "housing credit benefits-program", "housing\u2013credit benefit program", "housing\u2014credit benefit program", "a housing credit benefit program", "the housing credit benefit program", "a housing credit benefits program", "housing\u2013credit\u2013benefit", "housing\u2013credit\u2013benefits", "housing\u2014credit\u2014benefit", "housing credit benefit for team", "housing credit benefits for team", "housing credit benefit for the team", "housing credit benefits for the team", "including housing credit benefit", "including housing credit benefits", "includes a housing credit benefit", "includes the housing credit benefit", "including a housing credit benefit", "including the housing credit benefit", "your housing credit benefit", "housing credit benefit packages", "housing credit benefit plans", "housing credit benefits packages", "housing credit benefits plans", "housing credit benefit for everyone", "housing credit benefits for everyone", "housing credit benefit for members", "housing credit benefit for workers", "housing\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("housing credit benefit.").must).toEqual(onlySql);
  expect(post("housing  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
