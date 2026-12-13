import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["military leave benefits", "military differential pay", "reservist leave", "national guard leave"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["military service leave", "deployment leave", "military leave policy", "military leave allowance"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("workforce scheduling").must).toEqual([...onlySql, { skill: "workforce_scheduling", level: 2 }]);
  expect(post("shift planning").must).toEqual([...onlySql, { skill: "shift_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

test("review follow-up forms", () => {
  for (const tail of ["military leave", "military leave benefit", "paid military leave", "military leave pay"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});
