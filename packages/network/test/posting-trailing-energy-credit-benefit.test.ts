import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["energy credit benefit", "energy credit benefit program", "energy credit provided benefit", "energy credit allowance benefit", "energy credit stipend benefit", "energy credit coverage benefit", "energy credit perk benefit program", "energy credit access benefit program", "energy credit benefit provided", "employee energy credit benefit", "energy credit benefit program provided", "energy credit benefits", "energy credit benefit included", "energy credit benefit package", "includes energy credit benefit", "free energy credit benefit", "energy credit benefit-program", "energy-credit benefit-program", "energy credit benefit plan", "energy credit benefit offered", "energy credit benefits program", "energy credit-benefit", "energy-credit benefit", "energy-credit-benefit", "energy credit-benefit program", "energy credit benefits package", "employee energy credit benefits", "energy credit benefits included", "energy-credit benefits", "energy credit benefits plan", "energy credit benefits offered", "includes energy credit benefits", "free energy credit benefits", "a energy credit benefit", "the energy credit benefit", "(energy credit benefit)", "energy credit benefit?", "energy credit benefit:", "energy credit benefits program provided", "energy\u2013credit benefit", "a energy credit benefits", "the energy credit benefits", "free energy credit benefits program", "includes energy credit benefit program", "free energy credit benefit program", "energy credit benefit available", "energy credit benefits available", "employee energy credit benefits program", "our energy credit benefit", "with energy credit benefit", "energy credit\u2013benefit", "energy credit benefit for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["energy credit benefits for employees", "energy credit benefit for all employees", "energy credit benefits for all employees", "energy credit benefit for staff", "energy credit benefits for staff", "energy credit benefit for all staff", "energy credit benefits for all staff", "energy\u2014credit benefit", "energy credit\u2014benefit", "energy\u2014credit benefits", "energy credit\u2014benefits", "energy\u2013credit benefits", "energy credit\u2013benefits", "energy credit-benefits", "energy-credit-benefits", "energy credit-benefits program", "energy-credit benefits program", "energy-credit benefit program", "energy-credit benefit plan", "energy-credit benefits plan", "energy credit benefit programs", "energy credit benefits programs", "energy credit benefits-program", "energy\u2013credit benefit program", "energy\u2014credit benefit program", "a energy credit benefit program", "the energy credit benefit program", "a energy credit benefits program", "energy\u2013credit\u2013benefit", "energy\u2013credit\u2013benefits", "energy\u2014credit\u2014benefit", "energy credit benefit for team", "energy credit benefits for team", "energy credit benefit for the team", "energy credit benefits for the team", "including energy credit benefit", "including energy credit benefits", "includes a energy credit benefit", "includes the energy credit benefit", "including a energy credit benefit", "including the energy credit benefit", "your energy credit benefit", "energy credit benefit packages", "energy credit benefit plans", "energy credit benefits packages", "energy credit benefits plans", "energy credit benefit for everyone", "energy credit benefits for everyone", "energy credit benefit for members", "energy credit benefit for workers", "energy\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("energy credit benefit.").must).toEqual(onlySql);
  expect(post("energy  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
