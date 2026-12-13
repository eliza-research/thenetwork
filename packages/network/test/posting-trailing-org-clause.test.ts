import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, remote, must have SQL, ${tail}`);

test("a trailing reports-to or team-size clause is not a must-have skill", () => {
  expect(post("reports to: CTO").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("reports to: VP Engineering, dotted line to CEO").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("team size: 5").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("team of 5").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("reports to CTO").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("reports to CTO, dotted line to CEO").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("team size 5").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("team of 5 engineers").must).toEqual([{ skill: "sql", level: 2 }]);
});

test("a trailing salary or compensation label is not a must-have skill", () => {
  expect(post("salary: $100k").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("compensation: $100k-$120k").must).toEqual([{ skill: "sql", level: 2 }]);
});

test("org-adjacent skills and a plain list are unchanged", () => {
  expect(post("salary negotiation").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "salary_negotiation", level: 2 }]);
  expect(post("team leadership").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "team_leadership", level: 2 }]);
  expect(post("Python").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "python", level: 2 }]);
});
