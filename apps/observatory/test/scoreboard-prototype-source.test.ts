import { expect, test } from "vitest";
import { scoreboard } from "../src/scoring.ts";
import type { ObsOpportunity } from "../src/types.ts";

const opp = (source: string) => ({ source, state: "PROPOSED", participants: [], status: {}, enjoyment: {} }) as unknown as ObsOpportunity;

test("a prototype-named source keeps its own label and zero extra points", () => {
  const lines = scoreboard([opp("toString"), opp("constructor"), opp("player")]);
  expect(lines.find(l => l.source === "toString")).toMatchObject({ label: "toString", points: 0 });
  expect(lines.find(l => l.source === "constructor")).toMatchObject({ label: "constructor", points: 0 });
  expect(lines.find(l => l.source === "player")).toMatchObject({ label: "You", points: 0 });
});
