import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["location independent", "location-independent", "hybrid schedule", "hybrid work schedule"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["hybrid role", "3 days in office", "three days in office", "2 days on-site per week", "in-office days", "hybrid position"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("remote team management").must).toEqual([...onlySql, { skill: "remote_team_management", level: 2 }]);
  expect(post("location scouting").must).toEqual([...onlySql, { skill: "location_scouting", level: 2 }]);
  expect(post("office coordination").must).toEqual([...onlySql, { skill: "office_coordination", level: 2 }]);
  expect(post("hybrid cloud").must).toEqual([...onlySql, { skill: "hybrid_cloud", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
