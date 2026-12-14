import { expect, test } from "vitest";
import { scoreboard } from "../src/scoring.ts";
import type { ObsOpportunity } from "../src/types.ts";

const opp = (source: string) =>
  ({ source, state: "PROPOSED", participants: [], status: {}, enjoyment: {} }) as unknown as ObsOpportunity;

test("scoreboard order is deterministic when sources tie on points", () => {
  const forward = scoreboard([opp("network"), opp("engine")]).map(s => s.source);
  const reversed = scoreboard([opp("engine"), opp("network")]).map(s => s.source);
  expect(forward).toEqual(["player", "engine", "network"]);
  expect(reversed).toEqual(forward);
});
