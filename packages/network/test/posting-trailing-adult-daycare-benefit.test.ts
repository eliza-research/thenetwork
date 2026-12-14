import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["adult daycare benefit", "adult daycare benefit program", "adult daycare provided benefit", "adult daycare allowance benefit", "adult daycare stipend benefit", "adult daycare coverage benefit", "adult daycare perk benefit program", "adult daycare access benefit program", "adult daycare benefit provided", "employee adult daycare benefit", "adult daycare benefit program provided", "adult daycare benefits", "adult daycare benefit included", "adult daycare benefit package", "includes adult daycare benefit", "free adult daycare benefit", "adult daycare benefit-program", "adult-daycare benefit-program", "adult daycare benefit plan", "adult daycare benefit offered", "adult daycare benefits program", "adult daycare-benefit", "adult-daycare benefit", "adult-daycare-benefit", "adult daycare-benefit program", "adult daycare benefits package", "employee adult daycare benefits", "adult daycare benefits included", "adult-daycare benefits", "adult daycare benefits plan", "adult daycare benefits offered", "includes adult daycare benefits", "free adult daycare benefits", "a adult daycare benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the adult daycare benefit", "(adult daycare benefit)", "adult daycare benefit?", "adult daycare benefit:", "adult daycare benefits program provided", "adult\u2013daycare benefit", "a adult daycare benefits", "the adult daycare benefits", "free adult daycare benefits program", "includes adult daycare benefit program", "free adult daycare benefit program", "adult daycare benefit available", "adult daycare benefits available", "employee adult daycare benefits program", "our adult daycare benefit", "with adult daycare benefit", "adult daycare\u2013benefit", "adult daycare benefit for employees", "adult daycare benefits for employees", "adult daycare benefit for all employees", "adult daycare benefits for all employees", "adult daycare benefit for staff", "adult daycare benefits for staff", "adult daycare benefit for all staff", "adult daycare benefits for all staff", "adult\u2014daycare benefit", "adult daycare\u2014benefit", "adult\u2014daycare benefits", "adult daycare\u2014benefits", "adult\u2013daycare benefits", "adult daycare\u2013benefits", "adult daycare-benefits", "adult-daycare-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("adult daycare benefit.").must).toEqual(onlySql);
  expect(post("adult  daycare benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("child development").must).toEqual([...onlySql, { skill: "child_development", level: 2 }]);
  expect(post("scheduling coordination").must).toEqual([...onlySql, { skill: "scheduling_coordination", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
