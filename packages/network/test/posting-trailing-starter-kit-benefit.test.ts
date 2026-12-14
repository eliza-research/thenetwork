import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["starter kit benefit", "starter kit benefit program", "starter kit provided benefit", "starter kit allowance benefit", "starter kit stipend benefit", "starter kit coverage benefit", "starter kit perk benefit program", "starter kit access benefit program", "starter kit benefit provided", "employee starter kit benefit", "starter kit benefit program provided", "starter kit benefits", "starter kit benefit included", "starter kit benefit package", "includes starter kit benefit", "free starter kit benefit", "starter kit benefit-program", "starter-kit benefit-program", "starter kit benefit plan", "starter kit benefit offered", "starter kit benefits program", "starter kit-benefit", "starter-kit benefit", "starter-kit-benefit", "starter kit-benefit program", "starter kit benefits package", "employee starter kit benefits", "starter kit benefits included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["starter-kit benefits", "starter kit benefits plan", "starter kit benefits offered", "includes starter kit benefits", "free starter kit benefits", "a starter kit benefit", "the starter kit benefit", "(starter kit benefit)", "starter kit benefit?", "starter kit benefit:", "starter kit benefits program provided", "starter\u2013kit benefit", "a starter kit benefits", "the starter kit benefits", "free starter kit benefits program", "includes starter kit benefit program", "free starter kit benefit program", "starter kit benefit available", "starter kit benefits available", "employee starter kit benefits program", "our starter kit benefit", "with starter kit benefit", "starter kit\u2013benefit", "starter kit benefit for employees", "starter kit benefits for employees", "starter kit benefit for all employees", "starter kit benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("starter kit benefit.").must).toEqual(onlySql);
  expect(post("starter  kit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
