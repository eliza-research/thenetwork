import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["library room benefit", "library room benefit program", "library room provided benefit", "library room allowance benefit", "library room stipend benefit", "library room coverage benefit", "library room perk benefit program", "library room access benefit program", "library room benefit provided", "employee library room benefit", "library room benefit program provided", "library room benefits", "library room benefit included", "library room benefit package", "includes library room benefit", "free library room benefit", "library room benefit-program", "library-room benefit-program", "library room benefit plan", "library room benefit offered", "library room benefits program", "library room-benefit", "library-room benefit", "library-room-benefit", "library room-benefit program", "library room benefits package", "employee library room benefits", "library room benefits included", "library-room benefits", "library room benefits plan", "library room benefits offered", "includes library room benefits", "free library room benefits", "a library room benefit", "the library room benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(library room benefit)", "library room benefit?", "library room benefit:", "library room benefits program provided", "library\u2013room benefit", "a library room benefits", "the library room benefits", "free library room benefits program", "includes library room benefit program", "free library room benefit program", "library room benefit available", "library room benefits available", "employee library room benefits program", "our library room benefit", "with library room benefit", "library room\u2013benefit", "library room benefit for employees", "library room benefits for employees", "library room benefit for all employees", "library room benefits for all employees", "library room benefit for staff", "library room benefits for staff", "library room benefit for all staff", "library room benefits for all staff", "library\u2014room benefit", "library room\u2014benefit", "library\u2014room benefits", "library room\u2014benefits", "library\u2013room benefits", "library room\u2013benefits", "library room-benefits", "library-room-benefits", "library room-benefits program", "library-room benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("library room benefit.").must).toEqual(onlySql);
  expect(post("library  room benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
