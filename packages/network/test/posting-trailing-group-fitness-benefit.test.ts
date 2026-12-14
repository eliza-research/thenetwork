import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["group fitness benefit", "group fitness benefit program", "group fitness provided benefit", "group fitness allowance benefit", "group fitness stipend benefit", "group fitness coverage benefit", "group fitness perk benefit program", "group fitness access benefit program", "group fitness benefit provided", "employee group fitness benefit", "group fitness benefit program provided", "group fitness benefits", "group fitness benefit included", "group fitness benefit package", "includes group fitness benefit", "free group fitness benefit", "group fitness benefit-program", "group-fitness benefit-program", "group fitness benefit plan", "group fitness benefit offered", "group fitness benefits program", "group fitness-benefit", "group-fitness benefit", "group-fitness-benefit", "group fitness-benefit program", "group fitness benefits package", "employee group fitness benefits", "group fitness benefits included", "group-fitness benefits", "group fitness benefits plan", "group fitness benefits offered", "includes group fitness benefits", "free group fitness benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a group fitness benefit", "the group fitness benefit", "(group fitness benefit)", "group fitness benefit?", "group fitness benefit:", "group fitness benefits program provided", "group\u2013fitness benefit", "a group fitness benefits", "the group fitness benefits", "free group fitness benefits program", "includes group fitness benefit program", "free group fitness benefit program", "group fitness benefit available", "group fitness benefits available", "employee group fitness benefits program", "our group fitness benefit", "with group fitness benefit", "group fitness\u2013benefit", "group fitness benefit for employees", "group fitness benefits for employees", "group fitness benefit for all employees", "group fitness benefits for all employees", "group fitness benefit for staff", "group fitness benefits for staff", "group fitness benefit for all staff", "group fitness benefits for all staff", "group\u2014fitness benefit", "group fitness\u2014benefit", "group\u2014fitness benefits", "group fitness\u2014benefits", "group\u2013fitness benefits", "group fitness\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("group fitness benefit.").must).toEqual(onlySql);
  expect(post("group  fitness benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
