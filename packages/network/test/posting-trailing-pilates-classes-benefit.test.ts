import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["pilates classes benefit", "pilates classes benefit program", "pilates classes provided benefit", "pilates classes allowance benefit", "pilates classes stipend benefit", "pilates classes coverage benefit", "pilates classes perk benefit program", "pilates classes access benefit program", "pilates classes benefit provided", "employee pilates classes benefit", "pilates classes benefit program provided", "pilates classes benefits", "pilates classes benefit included", "pilates classes benefit package", "includes pilates classes benefit", "free pilates classes benefit", "pilates classes benefit-program", "pilates-classes benefit-program", "pilates classes benefit plan", "pilates classes benefit offered", "pilates classes benefits program", "pilates classes-benefit", "pilates-classes benefit", "pilates-classes-benefit", "pilates classes-benefit program", "pilates classes benefits package", "employee pilates classes benefits", "pilates classes benefits included", "pilates-classes benefits", "pilates classes benefits plan", "pilates classes benefits offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["includes pilates classes benefits", "free pilates classes benefits", "a pilates classes benefit", "the pilates classes benefit", "(pilates classes benefit)", "pilates classes benefit?", "pilates classes benefit:", "pilates\u2013classes benefit", "a pilates classes benefits", "the pilates classes benefits", "free pilates classes benefits program", "includes pilates classes benefit program", "free pilates classes benefit program", "pilates classes benefit available", "pilates classes benefits available", "our pilates classes benefit", "with pilates classes benefit", "pilates classes\u2013benefit", "pilates classes benefit for employees", "pilates classes benefits for employees", "pilates classes benefit for staff", "pilates classes benefits for staff", "pilates classes benefit for all staff", "pilates classes benefits for all staff", "pilates\u2014classes benefit", "pilates classes\u2014benefit", "pilates\u2014classes benefits", "pilates classes\u2014benefits", "pilates\u2013classes benefits", "pilates classes\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("pilates classes benefit.").must).toEqual(onlySql);
  expect(post("pilates  classes benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
