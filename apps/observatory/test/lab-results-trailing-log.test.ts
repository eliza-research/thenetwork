import { expect, test } from "vitest";
import { resultsOf } from "../src/lab.ts";

test("the child's indented JSON results are read even with a log line after them", () => {
  const out = 'starting\n{\n  "results": [{ "arm": "base" }]\n}\ndone in 3s\n';
  expect(resultsOf(out)?.results).toEqual([{ arm: "base" }]);
});

test("a trailing log line containing braces does not hide the results", () => {
  const out = 'boot\n{\n  "results": [{ "id": "a" }]\n}\nworker {done}';
  expect(resultsOf(out)?.results).toEqual([{ id: "a" }]);
});

test("a brace inside a string value does not end the results early", () => {
  const out = 'boot\n{\n  "results": [{ "id": "a}b" }]\n}\nworker {done}';
  expect(resultsOf(out)?.results).toEqual([{ id: "a}b" }]);
});

test("nested results survive a trailing log line with braces", () => {
  const out = 'boot\n{\n  "results": [{ "judge": { "invariants": 1 } }]\n}\ndone }';
  expect(resultsOf(out)?.results).toEqual([{ judge: { invariants: 1 } }]);
});
