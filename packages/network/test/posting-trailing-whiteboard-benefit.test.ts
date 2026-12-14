import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["whiteboard benefit", "whiteboard benefit program", "whiteboard provided benefit", "whiteboard allowance benefit", "whiteboard stipend benefit", "whiteboard coverage benefit", "whiteboard perk benefit program", "whiteboard access benefit program", "whiteboard benefit provided", "employee whiteboard benefit", "whiteboard benefit program provided", "whiteboard benefits", "whiteboard benefit included", "whiteboard benefit package", "includes whiteboard benefit", "free whiteboard benefit", "whiteboard benefit-program", "whiteboard benefit plan", "whiteboard benefit offered", "whiteboard benefits program", "whiteboard-benefit", "whiteboard-benefit program", "whiteboard benefits package", "employee whiteboard benefits", "whiteboard benefits included", "whiteboard benefits plan", "whiteboard benefits offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["includes whiteboard benefits", "free whiteboard benefits", "a whiteboard benefit", "the whiteboard benefit", "(whiteboard benefit)", "whiteboard benefit?", "whiteboard benefit:", "whiteboard benefits program provided", "a whiteboard benefits", "the whiteboard benefits", "free whiteboard benefits program", "includes whiteboard benefit program", "free whiteboard benefit program", "whiteboard benefit available", "whiteboard benefits available", "employee whiteboard benefits program", "our whiteboard benefit", "with whiteboard benefit", "whiteboard benefit for employees", "whiteboard benefits for employees", "whiteboard benefit for all employees", "whiteboard benefits for all employees", "whiteboard benefit for staff", "whiteboard benefits for staff", "whiteboard benefit for all staff", "whiteboard benefits for all staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("whiteboard benefit.").must).toEqual(onlySql);
  expect(post("whiteboard  benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
