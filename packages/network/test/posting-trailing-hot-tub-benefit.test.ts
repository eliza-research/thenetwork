import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["hot tub benefit", "hot tub benefit program", "hot tub provided benefit", "hot tub allowance benefit", "hot tub stipend benefit", "hot tub coverage benefit", "hot tub perk benefit program", "hot tub access benefit program", "hot tub benefit provided", "employee hot tub benefit", "hot tub benefit program provided", "hot tub benefits", "hot tub benefit included", "hot tub benefit package", "includes hot tub benefit", "free hot tub benefit", "hot tub benefit-program", "hot-tub benefit-program", "hot tub benefit plan", "hot tub benefit offered", "hot tub benefits program", "hot tub-benefit", "hot-tub benefit", "hot-tub-benefit", "hot tub-benefit program", "hot tub benefits package", "employee hot tub benefits", "hot tub benefits included", "hot-tub benefits", "hot tub benefits plan", "hot tub benefits offered", "includes hot tub benefits", "free hot tub benefits", "a hot tub benefit", "the hot tub benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(hot tub benefit)", "hot tub benefit?", "hot tub benefit:", "hot tub benefits program provided", "hot\u2013tub benefit", "a hot tub benefits", "the hot tub benefits", "free hot tub benefits program", "includes hot tub benefit program", "free hot tub benefit program", "hot tub benefit available", "hot tub benefits available", "employee hot tub benefits program", "our hot tub benefit", "with hot tub benefit", "hot tub\u2013benefit", "hot tub benefit for employees", "hot tub benefits for employees", "hot tub benefit for all employees", "hot tub benefits for all employees", "hot tub benefit for staff", "hot tub benefits for staff", "hot tub benefit for all staff", "hot tub benefits for all staff", "hot\u2014tub benefit", "hot tub\u2014benefit", "hot\u2014tub benefits", "hot tub\u2014benefits", "hot\u2013tub benefits", "hot tub\u2013benefits", "hot tub-benefits", "hot-tub-benefits", "hot tub-benefits program", "hot-tub benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("hot tub benefit.").must).toEqual(onlySql);
  expect(post("hot  tub benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
