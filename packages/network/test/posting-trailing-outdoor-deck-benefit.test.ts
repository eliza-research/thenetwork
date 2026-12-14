import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["outdoor deck benefit", "outdoor deck benefit program", "outdoor deck provided benefit", "outdoor deck allowance benefit", "outdoor deck stipend benefit", "outdoor deck coverage benefit", "outdoor deck perk benefit program", "outdoor deck access benefit program", "outdoor deck benefit provided", "employee outdoor deck benefit", "outdoor deck benefit program provided", "outdoor deck benefits", "outdoor deck benefit included", "outdoor deck benefit package", "includes outdoor deck benefit", "free outdoor deck benefit", "outdoor deck benefit-program", "outdoor-deck benefit-program", "outdoor deck benefit plan", "outdoor deck benefit offered", "outdoor deck benefits program", "outdoor deck-benefit", "outdoor-deck benefit", "outdoor-deck-benefit", "outdoor deck-benefit program", "outdoor deck benefits package", "employee outdoor deck benefits", "outdoor deck benefits included", "outdoor-deck benefits", "outdoor deck benefits plan", "outdoor deck benefits offered", "includes outdoor deck benefits", "free outdoor deck benefits", "a outdoor deck benefit", "the outdoor deck benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(outdoor deck benefit)", "outdoor deck benefit?", "outdoor deck benefit:", "outdoor deck benefits program provided", "outdoor\u2013deck benefit", "a outdoor deck benefits", "the outdoor deck benefits", "free outdoor deck benefits program", "includes outdoor deck benefit program", "free outdoor deck benefit program", "outdoor deck benefit available", "outdoor deck benefits available", "employee outdoor deck benefits program", "our outdoor deck benefit", "with outdoor deck benefit", "outdoor deck\u2013benefit", "outdoor deck benefit for employees", "outdoor deck benefits for employees", "outdoor deck benefit for all employees", "outdoor deck benefits for all employees", "outdoor deck benefit for staff", "outdoor deck benefits for staff", "outdoor deck benefit for all staff", "outdoor deck benefits for all staff", "outdoor\u2014deck benefit", "outdoor deck\u2014benefit", "outdoor\u2014deck benefits", "outdoor deck\u2014benefits", "outdoor\u2013deck benefits", "outdoor deck\u2013benefits", "outdoor deck-benefits", "outdoor-deck-benefits", "outdoor deck-benefits program", "outdoor-deck benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("outdoor deck benefit.").must).toEqual(onlySql);
  expect(post("outdoor  deck benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
