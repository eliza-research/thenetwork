import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["volunteer program benefit", "volunteer program benefit program", "volunteer program provided benefit", "volunteer program allowance benefit", "volunteer program stipend benefit", "volunteer program coverage benefit", "volunteer program perk benefit program", "volunteer program access benefit program", "volunteer program benefit provided", "employee volunteer program benefit", "volunteer program benefits", "volunteer program benefit included", "volunteer program benefit package", "includes volunteer program benefit", "free volunteer program benefit", "volunteer program benefit-program", "volunteer-program benefit-program", "volunteer program benefit plan", "volunteer program benefit offered", "volunteer program benefits program", "volunteer program-benefit", "volunteer-program benefit", "volunteer-program-benefit", "volunteer program-benefit program", "volunteer program benefits package", "employee volunteer program benefits", "volunteer program benefits included", "volunteer-program benefits", "volunteer program benefits plan", "volunteer program benefits offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["includes volunteer program benefits", "free volunteer program benefits", "a volunteer program benefit", "the volunteer program benefit", "(volunteer program benefit)", "volunteer program benefit?", "volunteer program benefit:", "volunteer\u2013program benefit", "a volunteer program benefits", "the volunteer program benefits", "free volunteer program benefits program", "free volunteer program benefit program", "volunteer program benefit available", "volunteer program benefits available", "our volunteer program benefit", "with volunteer program benefit", "volunteer program\u2013benefit", "volunteer program benefit for employees", "volunteer program benefits for employees", "volunteer program benefit for staff", "volunteer program benefits for staff", "volunteer program benefit for all staff", "volunteer program benefits for all staff", "volunteer\u2014program benefit", "volunteer program\u2014benefit", "volunteer\u2014program benefits", "volunteer program\u2014benefits", "volunteer\u2013program benefits", "volunteer program\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("volunteer program benefit.").must).toEqual(onlySql);
  expect(post("volunteer  program benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
