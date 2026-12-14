import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["webcam cover benefit", "webcam cover benefit program", "webcam cover provided benefit", "webcam cover allowance benefit", "webcam cover stipend benefit", "webcam cover coverage benefit", "webcam cover perk benefit program", "webcam cover access benefit program", "webcam cover benefit provided", "employee webcam cover benefit", "webcam cover benefit program provided", "webcam cover benefits", "webcam cover benefit included", "webcam cover benefit package", "includes webcam cover benefit", "free webcam cover benefit", "webcam cover benefit-program", "webcam-cover benefit-program", "webcam cover benefit plan", "webcam cover benefit offered", "webcam cover benefits program", "webcam cover-benefit", "webcam-cover benefit", "webcam-cover-benefit", "webcam cover-benefit program", "webcam cover benefits package", "employee webcam cover benefits", "webcam cover benefits included", "webcam-cover benefits", "webcam cover benefits plan", "webcam cover benefits offered", "includes webcam cover benefits", "free webcam cover benefits", "a webcam cover benefit", "the webcam cover benefit", "(webcam cover benefit)", "webcam cover benefit?", "webcam cover benefit:", "webcam cover benefits program provided", "webcam\u2013cover benefit", "a webcam cover benefits", "the webcam cover benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free webcam cover benefits program", "includes webcam cover benefit program", "free webcam cover benefit program", "webcam cover benefit available", "webcam cover benefits available", "employee webcam cover benefits program", "our webcam cover benefit", "with webcam cover benefit", "webcam cover\u2013benefit", "webcam cover benefit for employees", "webcam cover benefits for employees", "webcam cover benefit for all employees", "webcam cover benefits for all employees", "webcam cover benefit for staff", "webcam cover benefits for staff", "webcam cover benefit for all staff", "webcam cover benefits for all staff", "webcam\u2014cover benefit", "webcam cover\u2014benefit", "webcam\u2014cover benefits", "webcam cover\u2014benefits", "webcam\u2013cover benefits", "webcam cover\u2013benefits", "webcam cover-benefits", "webcam-cover-benefits", "webcam cover-benefits program", "webcam-cover benefits program", "webcam-cover benefit program", "webcam-cover benefit plan", "webcam-cover benefits plan", "webcam cover benefit programs", "webcam cover benefits programs", "webcam cover benefits-program", "webcam\u2013cover benefit program", "webcam\u2014cover benefit program", "a webcam cover benefit program", "the webcam cover benefit program", "a webcam cover benefits program", "webcam\u2013cover\u2013benefit", "webcam\u2013cover\u2013benefits", "webcam\u2014cover\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("webcam cover benefit.").must).toEqual(onlySql);
  expect(post("webcam  cover benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
