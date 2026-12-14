import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["gallery pass benefit", "gallery pass benefit program", "gallery pass provided benefit", "gallery pass allowance benefit", "gallery pass stipend benefit", "gallery pass coverage benefit", "gallery pass perk benefit program", "gallery pass access benefit program", "gallery pass benefit provided", "employee gallery pass benefit", "gallery pass benefit program provided", "gallery pass benefits", "gallery pass benefit included", "gallery pass benefit package", "includes gallery pass benefit", "free gallery pass benefit", "gallery pass benefit-program", "gallery-pass benefit-program", "gallery pass benefit plan", "gallery pass benefit offered", "gallery pass benefits program", "gallery pass-benefit", "gallery-pass benefit", "gallery-pass-benefit", "gallery pass-benefit program", "gallery pass benefits package", "employee gallery pass benefits", "gallery pass benefits included", "gallery-pass benefits", "gallery pass benefits plan", "gallery pass benefits offered", "includes gallery pass benefits", "free gallery pass benefits", "a gallery pass benefit", "the gallery pass benefit", "(gallery pass benefit)", "gallery pass benefit?", "gallery pass benefit:", "gallery pass benefits program provided", "gallery\u2013pass benefit", "a gallery pass benefits", "the gallery pass benefits", "free gallery pass benefits program", "includes gallery pass benefit program", "free gallery pass benefit program", "gallery pass benefit available", "gallery pass benefits available", "employee gallery pass benefits program", "our gallery pass benefit", "with gallery pass benefit", "gallery pass\u2013benefit", "gallery pass benefit for employees", "gallery pass benefits for employees", "gallery pass benefit for all employees", "gallery pass benefits for all employees", "gallery pass benefit for staff", "gallery pass benefits for staff", "gallery pass benefit for all staff", "gallery pass benefits for all staff", "gallery\u2014pass benefit", "gallery pass\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["gallery\u2014pass benefits", "gallery pass\u2014benefits", "gallery\u2013pass benefits", "gallery pass\u2013benefits", "gallery pass-benefits", "gallery-pass-benefits", "gallery pass-benefits program", "gallery-pass benefits program", "gallery-pass benefit program", "gallery-pass benefit plan", "gallery-pass benefits plan", "gallery pass benefit programs", "gallery pass benefits programs", "gallery pass benefits-program", "gallery\u2013pass benefit program", "gallery\u2014pass benefit program", "a gallery pass benefit program", "the gallery pass benefit program", "a gallery pass benefits program", "gallery\u2013pass\u2013benefit", "gallery\u2013pass\u2013benefits", "gallery\u2014pass\u2014benefit", "gallery pass benefit for team", "gallery pass benefits for team", "gallery pass benefit for the team", "gallery pass benefits for the team", "including gallery pass benefit", "including gallery pass benefits", "includes a gallery pass benefit", "includes the gallery pass benefit", "including a gallery pass benefit", "including the gallery pass benefit", "your gallery pass benefit", "gallery pass benefit packages", "gallery pass benefit plans", "gallery pass benefits packages", "gallery pass benefits plans", "gallery pass benefit for everyone", "gallery pass benefits for everyone", "gallery pass benefit for members", "gallery pass benefit for workers", "gallery\u2014pass\u2014benefits", "gallery pass benefit for team members", "gallery pass benefits for team members", "gallery pass benefit for colleagues", "gallery pass benefits for colleagues", "gallery pass benefit for teammates", "gallery pass benefits for teammates", "gallery pass benefits for workers", "gallery pass benefit for all workers", "gallery pass benefit for personnel", "gallery pass benefits for personnel", "gallery pass benefits for all workers", "gallery pass benefit for all colleagues", "gallery pass benefits for all colleagues", "gallery pass benefit for all teammates", "gallery pass benefits for all teammates", "gallery pass benefit for all personnel", "gallery pass benefits for all personnel", "gallery pass benefits for all members", "gallery pass benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("gallery pass benefit.").must).toEqual(onlySql);
  expect(post("gallery  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
