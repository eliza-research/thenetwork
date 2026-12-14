import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["dart board benefit", "dart board benefit program", "dart board provided benefit", "dart board allowance benefit", "dart board stipend benefit", "dart board coverage benefit", "dart board perk benefit program", "dart board access benefit program", "dart board benefit provided", "employee dart board benefit", "dart board benefit program provided", "dart board benefits", "dart board benefit included", "dart board benefit package", "includes dart board benefit", "free dart board benefit", "dart board benefit-program", "dart-board benefit-program", "dart board benefit plan", "dart board benefit offered", "dart board benefits program", "dart board-benefit", "dart-board benefit", "dart-board-benefit", "dart board-benefit program", "dart board benefits package", "employee dart board benefits", "dart board benefits included", "dart-board benefits", "dart board benefits plan", "dart board benefits offered", "includes dart board benefits", "free dart board benefits", "a dart board benefit", "the dart board benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(dart board benefit)", "dart board benefit?", "dart board benefit:", "dart board benefits program provided", "dart\u2013board benefit", "a dart board benefits", "the dart board benefits", "free dart board benefits program", "includes dart board benefit program", "free dart board benefit program", "dart board benefit available", "dart board benefits available", "employee dart board benefits program", "our dart board benefit", "with dart board benefit", "dart board\u2013benefit", "dart board benefit for employees", "dart board benefits for employees", "dart board benefit for all employees", "dart board benefits for all employees", "dart board benefit for staff", "dart board benefits for staff", "dart board benefit for all staff", "dart board benefits for all staff", "dart\u2014board benefit", "dart board\u2014benefit", "dart\u2014board benefits", "dart board\u2014benefits", "dart\u2013board benefits", "dart board\u2013benefits", "dart board-benefits", "dart-board-benefits", "dart board-benefits program", "dart-board benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("dart board benefit.").must).toEqual(onlySql);
  expect(post("dart  board benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
