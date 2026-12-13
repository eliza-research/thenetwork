import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["fertility stipend", "ivf coverage", "ivf benefit", "ivf benefits", "ivf reimbursement", "fertility treatment coverage"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["egg freezing benefit", "egg freezing coverage"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("fertility counseling").must).toEqual([...onlySql, { skill: "fertility_counseling", level: 2 }]);
  expect(post("reproductive medicine").must).toEqual([...onlySql, { skill: "reproductive_medicine", level: 2 }]);
  expect(post("embryology").must).toEqual([...onlySql, { skill: "embryology", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
