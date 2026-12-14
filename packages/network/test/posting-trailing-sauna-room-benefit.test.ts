import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["sauna room benefit", "sauna room benefit program", "sauna room provided benefit", "sauna room allowance benefit", "sauna room stipend benefit", "sauna room coverage benefit", "sauna room perk benefit program", "sauna room access benefit program", "sauna room benefit provided", "employee sauna room benefit", "sauna room benefit program provided", "sauna room benefits", "sauna room benefit included", "sauna room benefit package", "includes sauna room benefit", "free sauna room benefit", "sauna room benefit-program", "sauna-room benefit-program", "sauna room benefit plan", "sauna room benefit offered", "sauna room benefits program", "sauna room-benefit", "sauna-room benefit", "sauna-room-benefit", "sauna room-benefit program", "sauna room benefits package", "employee sauna room benefits", "sauna room benefits included", "sauna-room benefits", "sauna room benefits plan", "sauna room benefits offered", "includes sauna room benefits", "free sauna room benefits", "a sauna room benefit", "the sauna room benefit", "(sauna room benefit)", "sauna room benefit?", "sauna room benefit:", "sauna room benefits program provided", "sauna\u2013room benefit", "a sauna room benefits", "the sauna room benefits", "free sauna room benefits program", "includes sauna room benefit program", "free sauna room benefit program", "sauna room benefit available", "sauna room benefits available", "employee sauna room benefits program", "our sauna room benefit", "with sauna room benefit", "sauna room\u2013benefit", "sauna room benefit for employees", "sauna room benefits for employees", "sauna room benefit for all employees", "sauna room benefits for all employees", "sauna room benefit for staff", "sauna room benefits for staff", "sauna room benefit for all staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["sauna room benefits for all staff", "sauna\u2014room benefit", "sauna room\u2014benefit", "sauna\u2014room benefits", "sauna room\u2014benefits", "sauna\u2013room benefits", "sauna room\u2013benefits", "sauna room-benefits", "sauna-room-benefits", "sauna room-benefits program", "sauna-room benefits program", "sauna-room benefit program", "sauna-room benefit plan", "sauna-room benefits plan", "sauna room benefit programs", "sauna room benefits programs", "sauna room benefits-program", "sauna\u2013room benefit program", "sauna\u2014room benefit program", "a sauna room benefit program", "the sauna room benefit program", "a sauna room benefits program", "sauna\u2013room\u2013benefit", "sauna\u2013room\u2013benefits", "sauna\u2014room\u2014benefit", "sauna room benefit for team", "sauna room benefits for team", "sauna room benefit for the team", "sauna room benefits for the team", "including sauna room benefit", "including sauna room benefits", "includes a sauna room benefit", "includes the sauna room benefit", "including a sauna room benefit", "including the sauna room benefit", "your sauna room benefit", "sauna room benefit packages", "sauna room benefit plans", "sauna room benefits packages", "sauna room benefits plans", "sauna room benefit for everyone", "sauna room benefits for everyone", "sauna room benefit for members", "sauna room benefit for workers", "sauna\u2014room\u2014benefits", "sauna room benefit for team members", "sauna room benefits for team members", "sauna room benefit for the team members", "sauna room benefits for the team members", "sauna room benefit for all team members", "sauna room benefit for colleagues", "sauna room benefits for colleagues", "sauna room benefit for teammates", "sauna room benefits for teammates", "sauna room benefits for workers", "sauna room benefit for all workers", "sauna room benefit for personnel", "sauna room benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("sauna room benefit.").must).toEqual(onlySql);
  expect(post("sauna  room benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});
