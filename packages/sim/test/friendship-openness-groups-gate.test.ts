import { expect, it } from "vitest";
import { opennessGroups } from "../src/apps/friendship/gates.ts";

const run = (proposedByOpenness: Record<string, { n: number; share: number }>) =>
  opennessGroups([{ proposedByOpenness }] as never).pass;

it("the openness-groups gate does not pass when nobody was proposed", () => {
  expect(run({})).toBe(false);
  expect(run({ anyone: { n: 10, share: 0 }, open: { n: 5, share: 0 } })).toBe(false);
  expect(run({ anyone: { n: 10, share: 0.5 }, open: { n: 5, share: 0.45 } })).toBe(true);
  expect(run({ anyone: { n: 10, share: 0.5 }, open: { n: 5, share: 0.3 } })).toBe(false);
});
