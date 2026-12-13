import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["telehealth benefit", "telemedicine benefit", "virtual care benefit", "telehealth benefits", "telemedicine coverage", "telehealth coverage"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["virtual doctor visits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("telemedicine").must).toEqual([...onlySql, { skill: "telemedicine", level: 2 }]);
  expect(post("telehealth operations").must).toEqual([...onlySql, { skill: "telehealth_operations", level: 2 }]);
  expect(post("virtual care coordination").must).toEqual([...onlySql, { skill: "virtual_care_coordination", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
