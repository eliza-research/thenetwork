import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["fmla", "fmla leave", "fmla benefit", "fmla benefits", "paid fmla leave", "family medical leave"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["fmla leave benefits", "paid fmla"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("fmla compliance").must).toEqual([...onlySql, { skill: "fmla_compliance", level: 2 }]);
  expect(post("leave administration").must).toEqual([...onlySql, { skill: "leave_administration", level: 2 }]);
  expect(post("hr policy").must).toEqual([...onlySql, { skill: "hr_policy", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
