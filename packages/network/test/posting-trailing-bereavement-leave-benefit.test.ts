import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["bereavement leave benefit", "bereavement leave benefit program", "bereavement leave provided benefit", "bereavement leave allowance benefit", "bereavement leave stipend benefit", "bereavement leave coverage benefit", "bereavement leave perk benefit program", "bereavement leave access benefit program", "bereavement leave benefit provided", "employee bereavement leave benefit", "bereavement leave benefits", "bereavement leave benefit included", "bereavement-leave benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["bereavement-leave benefit program", "bereavement leave benefit package", "includes bereavement leave benefit", "free bereavement leave benefit", "bereavement leave benefit-program", "bereavement-leave benefit-program", "bereavement leave-benefit", "bereavement-leave-benefit", "bereavement leave-benefit program", "bereavement leave benefit plan", "bereavement leave benefit offered", "bereavement leave benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("bereavement leave benefit.").must).toEqual(onlySql);
  expect(post("bereavement  leave benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
