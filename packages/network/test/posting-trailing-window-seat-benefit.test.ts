import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["window seat benefit", "window seat benefit program", "window seat provided benefit", "window seat allowance benefit", "window seat stipend benefit", "window seat coverage benefit", "window seat perk benefit program", "window seat access benefit program", "window seat benefit provided", "employee window seat benefit", "window seat benefit program provided", "window seat benefits", "window seat benefit included", "window seat benefit package", "includes window seat benefit", "free window seat benefit", "window seat benefit-program", "window-seat benefit-program", "window seat benefit plan", "window seat benefit offered", "window seat benefits program", "window seat-benefit", "window-seat benefit", "window-seat-benefit", "window seat-benefit program", "window seat benefits package", "employee window seat benefits", "window seat benefits included", "window-seat benefits", "window seat benefits plan", "window seat benefits offered", "includes window seat benefits", "free window seat benefits", "a window seat benefit", "the window seat benefit", "window-seat benefit program", "window-seat benefit plan", "window-seat benefits plan", "window seat benefit programs", "window seat benefits programs", "window seat benefits-program", "window\u2013seat benefit program", "window\u2014seat benefit program", "a window seat benefit program", "the window seat benefit program", "a window seat benefits program", "window\u2013seat\u2013benefit", "window\u2013seat\u2013benefits", "window\u2014seat\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(window seat benefit)", "window seat benefit?", "window seat benefit:", "window seat benefits program provided", "window\u2013seat benefit", "a window seat benefits", "the window seat benefits", "free window seat benefits program", "includes window seat benefit program", "free window seat benefit program", "window seat benefit available", "window seat benefits available", "employee window seat benefits program", "our window seat benefit", "with window seat benefit", "window seat\u2013benefit", "window seat benefit for employees", "window seat benefits for employees", "window seat benefit for all employees", "window seat benefits for all employees", "window seat benefit for staff", "window seat benefits for staff", "window seat benefit for all staff", "window seat benefits for all staff", "window\u2014seat benefit", "window seat\u2014benefit", "window\u2014seat benefits", "window seat\u2014benefits", "window\u2013seat benefits", "window seat\u2013benefits", "window seat-benefits", "window-seat-benefits", "window seat-benefits program", "window-seat benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("window seat benefit.").must).toEqual(onlySql);
  expect(post("window  seat benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
