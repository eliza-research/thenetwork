import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing remote-first or async-first clause is not a must-have skill", () => {
  for (const tail of ["remote-first culture", "async-first culture", "remote-first", "async-first", "remote-first team", "remote-first company", "async-first team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("a trailing distributed-team or culture clause is not a must-have skill", () => {
  for (const tail of ["distributed team", "fully distributed team", "global team", "flat hierarchy", "transparent culture", "values-driven culture", "open door policy", "distributed teams", "global teams"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("distributed systems").must)
    .toEqual([...onlySql, { skill: "distributed_systems", level: 2 }]);
  expect(post("remote team management").must)
    .toEqual([...onlySql, { skill: "remote_team_management", level: 2 }]);
  expect(post("culture building").must)
    .toEqual([...onlySql, { skill: "culture_building", level: 2 }]);
  expect(post("global marketing").must)
    .toEqual([...onlySql, { skill: "global_marketing", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
