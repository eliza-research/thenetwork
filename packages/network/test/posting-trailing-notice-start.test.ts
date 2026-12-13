import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["two weeks notice", "two-week notice", "2 weeks notice", "notice period", "available in two weeks", "asap start"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["start date asap", "start asap", "available to start asap", "start date flexible", "start date negotiable", "available in 2 weeks"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("workforce planning").must).toEqual([...onlySql, { skill: "workforce_planning", level: 2 }]);
  expect(post("onboarding coordination").must).toEqual([...onlySql, { skill: "onboarding_coordination", level: 2 }]);
  expect(post("notice drafting").must).toEqual([...onlySql, { skill: "notice_drafting", level: 2 }]);
  expect(post("scheduling").must).toEqual([...onlySql, { skill: "scheduling", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
