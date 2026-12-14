import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["yoga classes benefit", "yoga classes benefit program", "yoga classes provided benefit", "yoga classes allowance benefit", "yoga classes stipend benefit", "yoga classes coverage benefit", "yoga classes perk benefit program", "yoga classes access benefit program", "yoga classes benefit provided", "employee yoga classes benefit", "yoga classes benefit program provided", "yoga classes benefits", "yoga classes benefit included", "yoga classes benefit package", "includes yoga classes benefit", "free yoga classes benefit", "yoga classes benefit-program", "yoga-classes benefit-program", "yoga classes benefit plan", "yoga classes benefit offered", "yoga classes benefits program", "yoga classes-benefit", "yoga-classes benefit", "yoga-classes-benefit", "yoga classes-benefit program", "yoga classes benefits package", "employee yoga classes benefits", "yoga classes benefits included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["yoga-classes benefits", "yoga classes benefits plan", "yoga classes benefits offered", "includes yoga classes benefits", "free yoga classes benefits", "a yoga classes benefit", "the yoga classes benefit", "(yoga classes benefit)", "yoga classes benefit?", "yoga classes benefit:", "yoga classes benefits program provided", "yoga\u2013classes benefit", "a yoga classes benefits", "the yoga classes benefits", "free yoga classes benefits program", "includes yoga classes benefit program", "free yoga classes benefit program", "yoga classes benefit available", "yoga classes benefits available", "employee yoga classes benefits program", "our yoga classes benefit", "with yoga classes benefit", "yoga classes\u2013benefit", "yoga classes benefit for employees", "yoga classes benefits for employees", "yoga classes benefit for all employees", "yoga classes benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("yoga classes benefit.").must).toEqual(onlySql);
  expect(post("yoga  classes benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
