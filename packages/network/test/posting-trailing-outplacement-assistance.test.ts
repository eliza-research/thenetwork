import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["outplacement assistance", "outplacement services", "outplacement benefit", "outplacement benefits", "outplacement support", "outplacement assistance program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["career transition assistance", "outplacement service"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("career coaching").must).toEqual([...onlySql, { skill: "career_coaching", level: 2 }]);
  expect(post("resume writing").must).toEqual([...onlySql, { skill: "resume_writing", level: 2 }]);
  expect(post("job search coaching").must).toEqual([...onlySql, { skill: "job_search_coaching", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
