import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["resort stay benefit", "resort stay benefit program", "resort stay provided benefit", "resort stay allowance benefit", "resort stay stipend benefit", "resort stay coverage benefit", "resort stay perk benefit program", "resort stay access benefit program", "resort stay benefit provided", "employee resort stay benefit", "resort stay benefit program provided", "resort stay benefits", "resort stay benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["resort-stay benefit", "resort-stay benefit program", "resort stay benefit package", "includes resort stay benefit", "free resort stay benefit", "resort stay benefit-program", "resort-stay benefit-program", "resort stay-benefit", "resort-stay-benefit", "resort stay-benefit program", "resort stay benefit plan", "resort stay benefit offered", "resort stay benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("resort stay benefit.").must).toEqual(onlySql);
  expect(post("resort  stay benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
