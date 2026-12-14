import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["video games benefit", "video games benefit program", "video games provided benefit", "video games allowance benefit", "video games stipend benefit", "video games coverage benefit", "video games perk benefit program", "video games access benefit program", "video games benefit provided", "employee video games benefit", "video games benefit program provided", "video games benefits", "video games benefit included", "video games benefit package", "includes video games benefit", "free video games benefit", "video games benefit-program", "video-games benefit-program", "video games benefit plan", "video games benefit offered", "video games benefits program", "video games-benefit", "video-games benefit", "video-games-benefit", "video games-benefit program", "video games benefits package", "employee video games benefits", "video games benefits included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["video-games benefits", "video games benefits plan", "video games benefits offered", "includes video games benefits", "free video games benefits", "a video games benefit", "the video games benefit", "(video games benefit)", "video games benefit?", "video games benefit:", "video games benefits program provided", "video\u2013games benefit", "a video games benefits", "the video games benefits", "free video games benefits program", "includes video games benefit program", "free video games benefit program", "video games benefit available", "video games benefits available", "employee video games benefits program", "our video games benefit", "with video games benefit", "video games\u2013benefit", "video games benefit for employees", "video games benefits for employees", "video games benefit for all employees", "video games benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("video games benefit.").must).toEqual(onlySql);
  expect(post("video  games benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
