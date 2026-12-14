import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["utility setup benefit", "utility setup benefit program", "utility setup provided benefit", "utility setup allowance benefit", "utility setup stipend benefit", "utility setup coverage benefit", "utility setup perk benefit program", "utility setup access benefit program", "utility setup benefit provided", "employee utility setup benefit", "utility setup benefit program provided", "utility setup benefits", "utility setup benefit included", "utility setup benefit package", "includes utility setup benefit", "free utility setup benefit", "utility setup benefit-program", "utility-setup benefit-program", "utility setup benefit plan", "utility setup benefit offered", "utility setup benefits program", "utility setup-benefit", "utility-setup benefit", "utility-setup-benefit", "utility setup-benefit program", "utility setup benefits package", "employee utility setup benefits", "utility setup benefits included", "utility-setup benefits", "utility setup benefits plan", "utility setup benefits offered", "includes utility setup benefits", "free utility setup benefits", "a utility setup benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the utility setup benefit", "(utility setup benefit)", "utility setup benefit?", "utility setup benefit:", "utility setup benefits program provided", "utility\u2013setup benefit", "a utility setup benefits", "the utility setup benefits", "free utility setup benefits program", "includes utility setup benefit program", "free utility setup benefit program", "utility setup benefit available", "utility setup benefits available", "employee utility setup benefits program", "our utility setup benefit", "with utility setup benefit", "utility setup\u2013benefit", "utility setup benefit for employees", "utility setup benefits for employees", "utility setup benefit for all employees", "utility setup benefits for all employees", "utility setup benefit for staff", "utility setup benefits for staff", "utility setup benefit for all staff", "utility setup benefits for all staff", "utility\u2014setup benefit", "utility setup\u2014benefit", "utility\u2014setup benefits", "utility setup\u2014benefits", "utility\u2013setup benefits", "utility setup\u2013benefits", "utility setup-benefits", "utility-setup-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("utility setup benefit.").must).toEqual(onlySql);
  expect(post("utility  setup benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
