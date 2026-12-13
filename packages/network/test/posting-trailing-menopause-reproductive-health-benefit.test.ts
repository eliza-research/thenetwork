import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["menopause benefit", "menopause benefits", "menopause support", "menopause coverage", "reproductive health benefit", "reproductive health benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["reproductive health coverage", "menopause benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("reproductive health services").must).toEqual([...onlySql, { skill: "reproductive_health_services", level: 2 }]);
  expect(post("gynecology").must).toEqual([...onlySql, { skill: "gynecology", level: 2 }]);
  expect(post("obstetrics").must).toEqual([...onlySql, { skill: "obstetrics", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
