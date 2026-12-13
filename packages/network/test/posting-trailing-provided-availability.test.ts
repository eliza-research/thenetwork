import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, remote, must have SQL, ${tail}`);

test("a trailing equipment or training provided clause is not a must-have skill", () => {
  expect(post("equipment provided").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("equipment provided, laptop included").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("training provided").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("paid training").must).toEqual([{ skill: "sql", level: 2 }]);
});

test("a trailing weekend, overtime or schedule clause is not a must-have skill", () => {
  expect(post("weekends required").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("weekend availability").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("overtime available").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("flexible schedule").must).toEqual([{ skill: "sql", level: 2 }]);
});

test("provided-adjacent skills and a plain list are unchanged", () => {
  expect(post("training delivery").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "training_delivery", level: 2 }]);
  expect(post("equipment maintenance").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "equipment_maintenance", level: 2 }]);
  expect(post("Python").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "python", level: 2 }]);
});

test("a genuine skill after an equipment-provided clause survives", () => {
  expect(post("equipment provided, Python").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "python", level: 2 }]);
  expect(post("equipment provided, laptop included, Python").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "python", level: 2 }]);
  expect(post("training provided, Python").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "python", level: 2 }]);
});
