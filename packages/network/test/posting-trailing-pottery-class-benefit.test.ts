import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["pottery class benefit", "pottery class benefit program", "pottery class provided benefit", "pottery class allowance benefit", "pottery class stipend benefit", "pottery class coverage benefit", "pottery class perk benefit program", "pottery class access benefit program", "pottery class benefit provided", "employee pottery class benefit", "pottery class benefit program provided", "pottery class benefits", "pottery class benefit included", "pottery class benefit package", "includes pottery class benefit", "free pottery class benefit", "pottery class benefit-program", "pottery-class benefit-program", "pottery class benefit plan", "pottery class benefit offered", "pottery class benefits program", "pottery class-benefit", "pottery-class benefit", "pottery-class-benefit", "pottery class-benefit program", "pottery class benefits package", "employee pottery class benefits", "pottery class benefits included", "pottery-class benefits", "pottery class benefits plan", "pottery class benefits offered", "includes pottery class benefits", "free pottery class benefits", "a pottery class benefit", "the pottery class benefit", "(pottery class benefit)", "pottery class benefit?", "pottery class benefit:", "pottery class benefits program provided", "pottery\u2013class benefit", "a pottery class benefits", "the pottery class benefits", "free pottery class benefits program", "includes pottery class benefit program", "free pottery class benefit program", "pottery class benefit available", "pottery class benefits available", "employee pottery class benefits program", "our pottery class benefit", "with pottery class benefit", "pottery class\u2013benefit", "pottery class benefit for employees", "pottery class benefits for employees", "pottery class benefit for all employees", "pottery class benefits for all employees", "pottery class benefit for staff", "pottery class benefits for staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["pottery class benefit for all staff", "pottery class benefits for all staff", "pottery\u2014class benefit", "pottery class\u2014benefit", "pottery\u2014class benefits", "pottery class\u2014benefits", "pottery\u2013class benefits", "pottery class\u2013benefits", "pottery class-benefits", "pottery-class-benefits", "pottery class-benefits program", "pottery-class benefits program", "pottery-class benefit program", "pottery-class benefit plan", "pottery-class benefits plan", "pottery class benefit programs", "pottery class benefits programs", "pottery class benefits-program", "pottery\u2013class benefit program", "pottery\u2014class benefit program", "a pottery class benefit program", "the pottery class benefit program", "a pottery class benefits program", "pottery\u2013class\u2013benefit", "pottery\u2013class\u2013benefits", "pottery\u2014class\u2014benefit", "pottery class benefit for team", "pottery class benefits for team", "pottery class benefit for the team", "pottery class benefits for the team", "including pottery class benefit", "including pottery class benefits", "includes a pottery class benefit", "includes the pottery class benefit", "including a pottery class benefit", "including the pottery class benefit", "your pottery class benefit", "pottery class benefit packages", "pottery class benefit plans", "pottery class benefits packages", "pottery class benefits plans", "pottery class benefit for everyone", "pottery class benefits for everyone", "pottery class benefit for members", "pottery class benefit for workers", "pottery\u2014class\u2014benefits", "pottery class benefit for team members", "pottery class benefits for team members", "pottery class benefit for colleagues", "pottery class benefits for colleagues", "pottery class benefit for teammates", "pottery class benefits for teammates", "pottery class benefits for workers", "pottery class benefit for all workers", "pottery class benefit for personnel", "pottery class benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("pottery class benefit.").must).toEqual(onlySql);
  expect(post("pottery  class benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
