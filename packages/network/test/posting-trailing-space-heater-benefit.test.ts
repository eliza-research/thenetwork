import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["space heater benefit", "space heater benefit program", "space heater provided benefit", "space heater allowance benefit", "space heater stipend benefit", "space heater coverage benefit", "space heater perk benefit program", "space heater access benefit program", "space heater benefit provided", "employee space heater benefit", "space heater benefit program provided", "space heater benefits", "space heater benefit included", "space heater benefit package", "includes space heater benefit", "free space heater benefit", "space heater benefit-program", "space-heater benefit-program", "space heater benefit plan", "space heater benefit offered", "space heater benefits program", "space heater-benefit", "space-heater benefit", "space-heater-benefit", "space heater-benefit program", "space heater benefits package", "employee space heater benefits", "space heater benefits included", "space-heater benefits", "space heater benefits plan", "space heater benefits offered", "includes space heater benefits", "free space heater benefits", "a space heater benefit", "the space heater benefit", "space-heater benefit program", "space-heater benefit plan", "space-heater benefits plan", "space heater benefit programs", "space heater benefits programs", "space heater benefits-program", "space\u2013heater benefit program", "space\u2014heater benefit program", "a space heater benefit program", "the space heater benefit program", "a space heater benefits program", "space\u2013heater\u2013benefit", "space\u2013heater\u2013benefits", "space\u2014heater\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(space heater benefit)", "space heater benefit?", "space heater benefit:", "space heater benefits program provided", "space\u2013heater benefit", "a space heater benefits", "the space heater benefits", "free space heater benefits program", "includes space heater benefit program", "free space heater benefit program", "space heater benefit available", "space heater benefits available", "employee space heater benefits program", "our space heater benefit", "with space heater benefit", "space heater\u2013benefit", "space heater benefit for employees", "space heater benefits for employees", "space heater benefit for all employees", "space heater benefits for all employees", "space heater benefit for staff", "space heater benefits for staff", "space heater benefit for all staff", "space heater benefits for all staff", "space\u2014heater benefit", "space heater\u2014benefit", "space\u2014heater benefits", "space heater\u2014benefits", "space\u2013heater benefits", "space heater\u2013benefits", "space heater-benefits", "space-heater-benefits", "space heater-benefits program", "space-heater benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("space heater benefit.").must).toEqual(onlySql);
  expect(post("space  heater benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
