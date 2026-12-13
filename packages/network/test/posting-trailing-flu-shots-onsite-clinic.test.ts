import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["flu shots", "free flu shot", "on-site clinic", "onsite clinic", "on-site health clinic", "health screenings"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["vaccination clinic", "on-site medical clinic"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("reviewer-flagged trailing clause forms are not must-have skills", () => {
  for (const tail of ["free health screenings", "annual flu shots", "annual health screening", "flu vaccinations", "on-site vaccinations"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("clinic management").must).toEqual([...onlySql, { skill: "clinic_management", level: 2 }]);
  expect(post("vaccination administration").must).toEqual([...onlySql, { skill: "vaccination_administration", level: 2 }]);
  expect(post("health screening coordination").must).toEqual([...onlySql, { skill: "health_screening_coordination", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
