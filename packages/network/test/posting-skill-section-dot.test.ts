import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have ${tail}`);

test("a dotted skill name does not end the skill section", () => {
  expect(post("node.js, Python").must)
    .toEqual([{ skill: "node_js", level: 2 }, { skill: "python", level: 2 }]);
  expect(post("Vue.js, React.js, TypeScript").must)
    .toEqual([{ skill: "vue_js", level: 2 }, { skill: "react_js", level: 2 }, { skill: "typescript", level: 2 }]);
  expect(post("C++, .NET, Python").must)
    .toEqual([{ skill: "c", level: 2 }, { skill: "net", level: 2 }, { skill: "python", level: 2 }]);
  expect(post("asp.net, C#").must)
    .toEqual([{ skill: "asp_net", level: 2 }, { skill: "c", level: 2 }]);
});

test("a version or decimal dot does not end the skill section", () => {
  expect(post("SQL, Python 3.11, Go").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "python", level: 3 }, { skill: "go", level: 2 }]);
  expect(post("SQL, Python 3.11.2, Go").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "python", level: 3 }, { skill: "go", level: 2 }]);
});

test("a sentence-ending period still ends the skill section", () => {
  expect(post("SQL, Python. Remote friendly").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "python", level: 2 }]);
  expect(post("SQL. Python, Go").must).toEqual([{ skill: "sql", level: 2 }]);
});

test("nice-to-have sections keep dotted skills too", () => {
  const p = parsePosting("hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, nice to have node.js, Python");
  expect(p.must).toEqual([{ skill: "sql", level: 2 }]);
  expect(p.nice).toEqual(["node_js", "python"]);
  const q = parsePosting("hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL. Nice to have: Python 3.11, Go");
  expect(q.nice).toContain("go");
  expect(q.nice).toHaveLength(2);
});
