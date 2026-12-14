import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["music room benefit", "music room benefit program", "music room provided benefit", "music room allowance benefit", "music room stipend benefit", "music room coverage benefit", "music room perk benefit program", "music room access benefit program", "music room benefit provided", "employee music room benefit", "music room benefit program provided", "music room benefits", "music room benefit included", "music room benefit package", "includes music room benefit", "free music room benefit", "music room benefit-program", "music-room benefit-program", "music room benefit plan", "music room benefit offered", "music room benefits program", "music room-benefit", "music-room benefit", "music-room-benefit", "music room-benefit program", "music room benefits package", "employee music room benefits", "music room benefits included", "music-room benefits", "music room benefits plan", "music room benefits offered", "includes music room benefits", "free music room benefits", "a music room benefit", "the music room benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(music room benefit)", "music room benefit?", "music room benefit:", "music room benefits program provided", "music\u2013room benefit", "a music room benefits", "the music room benefits", "free music room benefits program", "includes music room benefit program", "free music room benefit program", "music room benefit available", "music room benefits available", "employee music room benefits program", "our music room benefit", "with music room benefit", "music room\u2013benefit", "music room benefit for employees", "music room benefits for employees", "music room benefit for all employees", "music room benefits for all employees", "music room benefit for staff", "music room benefits for staff", "music room benefit for all staff", "music room benefits for all staff", "music\u2014room benefit", "music room\u2014benefit", "music\u2014room benefits", "music room\u2014benefits", "music\u2013room benefits", "music room\u2013benefits", "music room-benefits", "music-room-benefits", "music room-benefits program", "music-room benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("music room benefit.").must).toEqual(onlySql);
  expect(post("music  room benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
