import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["work anniversary benefit", "work anniversary benefit program", "work anniversary provided benefit", "work anniversary allowance benefit", "work anniversary stipend benefit", "work anniversary coverage benefit", "work anniversary perk benefit program", "work anniversary access benefit program", "work anniversary benefit provided", "employee work anniversary benefit", "work anniversary benefits", "work anniversary benefit included", "work anniversary benefit package", "includes work anniversary benefit", "free work anniversary benefit", "work anniversary benefit-program", "work-anniversary benefit-program", "work anniversary benefit plan", "work anniversary benefit offered", "work anniversary benefits program", "work anniversary-benefit", "work-anniversary benefit", "work-anniversary-benefit", "work anniversary-benefit program", "work anniversary benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee work anniversary benefits", "work anniversary benefits included", "work-anniversary benefits", "work anniversary benefits plan", "work anniversary benefits offered", "includes work anniversary benefits", "free work anniversary benefits", "a work anniversary benefit", "the work anniversary benefit", "(work anniversary benefit)", "work anniversary benefit?", "work anniversary benefit:", "work\u2013anniversary benefit", "a work anniversary benefits", "the work anniversary benefits", "free work anniversary benefits program", "free work anniversary benefit program", "work anniversary benefit available", "work anniversary benefits available", "our work anniversary benefit", "with work anniversary benefit", "work anniversary\u2013benefit", "work anniversary benefit for employees", "work anniversary benefits for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("work anniversary benefit.").must).toEqual(onlySql);
  expect(post("work  anniversary benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
