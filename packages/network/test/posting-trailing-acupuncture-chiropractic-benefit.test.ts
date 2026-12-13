import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["acupuncture benefit", "acupuncture benefits", "acupuncture coverage", "chiropractic benefit", "chiropractic benefits", "chiropractic coverage"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["acupuncture benefit program", "chiropractic coverage benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("acupuncture").must).toEqual([...onlySql, { skill: "acupuncture", level: 2 }]);
  expect(post("chiropractic care").must).toEqual([...onlySql, { skill: "chiropractic_care", level: 2 }]);
  expect(post("physical therapy").must).toEqual([...onlySql, { skill: "physical_therapy", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
