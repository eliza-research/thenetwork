import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["tutoring service benefit", "tutoring service benefit program", "tutoring service provided benefit", "tutoring service allowance benefit", "tutoring service stipend benefit", "tutoring service coverage benefit", "tutoring service perk benefit program", "tutoring service access benefit program", "tutoring service benefit provided", "employee tutoring service benefit", "tutoring service benefits", "tutoring service benefit included", "tutoring-service benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["tutoring-service benefit program", "tutoring service benefit package", "includes tutoring service benefit", "free tutoring service benefit", "tutoring service benefit-program", "tutoring-service benefit-program", "tutoring service-benefit", "tutoring-service-benefit", "tutoring service-benefit program", "tutoring service benefit plan", "tutoring service benefit offered", "tutoring service benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("tutoring service benefit.").must).toEqual(onlySql);
  expect(post("tutoring  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
