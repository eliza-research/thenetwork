import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["meditation classes benefit", "meditation classes benefit program", "meditation classes provided benefit", "meditation classes allowance benefit", "meditation classes stipend benefit", "meditation classes coverage benefit", "meditation classes perk benefit program", "meditation classes benefit provided", "employee meditation classes benefit", "meditation classes benefits", "meditation classes benefit included", "meditation classes benefit package", "includes meditation classes benefit", "free meditation classes benefit", "meditation classes benefit-program", "meditation-classes benefit-program", "meditation classes benefit plan", "meditation classes benefit offered", "meditation classes benefits program", "meditation classes-benefit", "meditation-classes benefit", "meditation-classes-benefit", "meditation classes-benefit program", "meditation classes benefits package", "employee meditation classes benefits", "meditation classes benefits included", "meditation-classes benefits", "meditation classes benefits plan", "meditation classes benefits offered", "includes meditation classes benefits", "free meditation classes benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a meditation classes benefit", "the meditation classes benefit", "(meditation classes benefit)", "meditation classes benefit?", "meditation classes benefit:", "meditation\u2013classes benefit", "a meditation classes benefits", "the meditation classes benefits", "free meditation classes benefits program", "free meditation classes benefit program", "meditation classes benefit available", "meditation classes benefits available", "our meditation classes benefit", "with meditation classes benefit", "meditation classes\u2013benefit", "meditation classes benefit for employees", "meditation classes benefit for staff", "meditation classes benefits for staff", "meditation classes benefit for all staff", "meditation\u2014classes benefit", "meditation classes\u2014benefit", "meditation\u2014classes benefits", "meditation classes\u2014benefits", "meditation\u2013classes benefits", "meditation classes\u2013benefits", "meditation classes-benefits", "meditation-classes-benefits", "meditation classes-benefits program", "meditation-classes benefits program", "meditation classes benefit for all employees", "meditation classes benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("meditation classes benefit.").must).toEqual(onlySql);
  expect(post("meditation  classes benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
