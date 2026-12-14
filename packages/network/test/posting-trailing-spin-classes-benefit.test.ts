import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["spin classes benefit", "spin classes benefit program", "spin classes provided benefit", "spin classes allowance benefit", "spin classes stipend benefit", "spin classes coverage benefit", "spin classes perk benefit program", "spin classes access benefit program", "spin classes benefit provided", "employee spin classes benefit", "spin classes benefit program provided", "spin classes benefits", "spin classes benefit included", "spin classes benefit package", "includes spin classes benefit", "free spin classes benefit", "spin classes benefit-program", "spin-classes benefit-program", "spin classes benefit plan", "spin classes benefit offered", "spin classes benefits program", "spin classes-benefit", "spin-classes benefit", "spin-classes-benefit", "spin classes-benefit program", "spin classes benefits package", "employee spin classes benefits", "spin classes benefits included", "spin-classes benefits", "spin classes benefits plan", "spin classes benefits offered", "includes spin classes benefits", "free spin classes benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a spin classes benefit", "the spin classes benefit", "(spin classes benefit)", "spin classes benefit?", "spin classes benefit:", "spin classes benefits program provided", "spin\u2013classes benefit", "a spin classes benefits", "the spin classes benefits", "free spin classes benefits program", "includes spin classes benefit program", "free spin classes benefit program", "spin classes benefit available", "spin classes benefits available", "employee spin classes benefits program", "our spin classes benefit", "with spin classes benefit", "spin classes\u2013benefit", "spin classes benefit for employees", "spin classes benefits for employees", "spin classes benefit for all employees", "spin classes benefits for all employees", "spin classes benefit for staff", "spin classes benefits for staff", "spin classes benefit for all staff", "spin classes benefits for all staff", "spin\u2014classes benefit", "spin classes\u2014benefit", "spin\u2014classes benefits", "spin classes\u2014benefits", "spin\u2013classes benefits", "spin classes\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("spin classes benefit.").must).toEqual(onlySql);
  expect(post("spin  classes benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
