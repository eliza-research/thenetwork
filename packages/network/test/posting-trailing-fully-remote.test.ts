import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["fully remote", "100% remote", "permanently remote", "fully remote position"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["fully remote role", "remote position", "remote role", "fully remote work"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("remote support").must).toEqual([...onlySql, { skill: "remote_support", level: 2 }]);
  expect(post("distributed systems").must).toEqual([...onlySql, { skill: "distributed_systems", level: 2 }]);
  expect(post("network administration").must).toEqual([...onlySql, { skill: "network_administration", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
