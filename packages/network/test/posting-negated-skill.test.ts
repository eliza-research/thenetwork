import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("a negated must-have or nice-to-have item is not a posting skill", () => {
  const must = parsePosting("We're hiring a data analyst, must have SQL and Python, not Java. $90k-$120k, remote, 1 opening");
  expect(must.must).toEqual([{ skill: "sql", level: 2 }, { skill: "python", level: 2 }]);
  const no = parsePosting("We're hiring a data analyst, must have SQL, no Python. $90k-$120k, remote, 1 opening");
  expect(no.must).toEqual([{ skill: "sql", level: 2 }]);
  const postposed = parsePosting("We're hiring a data analyst, must have SQL, Python not required. $90k-$120k, remote, 1 opening");
  expect(postposed.must).toEqual([{ skill: "sql", level: 2 }]);
  const nice = parsePosting("We're hiring a data analyst, nice to have Tableau, not Excel. $90k-$120k, remote, 1 opening");
  expect(nice.nice).toEqual(["tableau"]);
});

test("ordinary skills that merely start with no/not letters stay", () => {
  const d = parsePosting("We're hiring a data analyst, must have Notion and no-code tools. $90k-$120k, remote, 1 opening");
  expect(d.must).toEqual([{ skill: "notion", level: 2 }, { skill: "no_code_tools", level: 2 }]);
});
