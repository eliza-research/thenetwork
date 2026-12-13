import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["bonding leave", "new parent leave", "caregiver leave", "compassionate leave", "voting leave", "time off to vote"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["paid bonding leave", "paid caregiver leave"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("caregiver training").must).toEqual([...onlySql, { skill: "caregiver_training", level: 2 }]);
  expect(post("leave administration").must).toEqual([...onlySql, { skill: "leave_administration", level: 2 }]);
  expect(post("voter outreach").must).toEqual([...onlySql, { skill: "voter_outreach", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
