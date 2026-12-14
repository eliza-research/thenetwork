import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["workshop space benefit", "workshop space benefit program", "workshop space provided benefit", "workshop space allowance benefit", "workshop space stipend benefit", "workshop space coverage benefit", "workshop space perk benefit program", "workshop space access benefit program", "workshop space benefit provided", "employee workshop space benefit", "workshop space benefit program provided", "workshop space benefits", "workshop space benefit included", "workshop space benefit package", "includes workshop space benefit", "free workshop space benefit", "workshop space benefit-program", "workshop-space benefit-program", "workshop space benefit plan", "workshop space benefit offered", "workshop space benefits program", "workshop space-benefit", "workshop-space benefit", "workshop-space-benefit", "workshop space-benefit program", "workshop space benefits package", "employee workshop space benefits", "workshop space benefits included", "workshop-space benefits", "workshop space benefits plan", "workshop space benefits offered", "includes workshop space benefits", "free workshop space benefits", "a workshop space benefit", "the workshop space benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(workshop space benefit)", "workshop space benefit?", "workshop space benefit:", "workshop space benefits program provided", "workshop\u2013space benefit", "a workshop space benefits", "the workshop space benefits", "free workshop space benefits program", "includes workshop space benefit program", "free workshop space benefit program", "workshop space benefit available", "workshop space benefits available", "employee workshop space benefits program", "our workshop space benefit", "with workshop space benefit", "workshop space\u2013benefit", "workshop space benefit for employees", "workshop space benefits for employees", "workshop space benefit for all employees", "workshop space benefit for staff", "workshop space benefits for staff", "workshop space benefit for all staff", "workshop space benefits for all staff", "workshop\u2014space benefit", "workshop space\u2014benefit", "workshop\u2014space benefits", "workshop space\u2014benefits", "workshop\u2013space benefits", "workshop space\u2013benefits", "workshop space-benefits", "workshop-space-benefits", "workshop space-benefits program", "workshop-space benefits program", "workshop space benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("workshop space benefit.").must).toEqual(onlySql);
  expect(post("workshop  space benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
