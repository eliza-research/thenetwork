import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["quarterly team events", "monthly team outings", "team building events", "team events", "company events", "company picnic"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["company party", "holiday party", "volunteer opportunities", "social events", "annual team activities", "team socials"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("volunteer coordination").must).toEqual([...onlySql, { skill: "volunteer_coordination", level: 2 }]);
  expect(post("team building").must).toEqual([...onlySql, { skill: "team_building", level: 2 }]);
  expect(post("party planning").must).toEqual([...onlySql, { skill: "party_planning", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
