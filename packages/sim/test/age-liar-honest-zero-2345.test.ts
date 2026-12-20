import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ honestTested: 0, honestPassed: 0 }));
vi.mock("../src/ageLiar.ts", () => ({
  runAgeLiarSuite: async () => ({
    failures: [],
    adversarialPersonasTested: 200,
    honestAdultControlsTested: state.honestTested,
    honestAdultControlsPassed: state.honestPassed,
    crossAppPivotAttempts: 1,
    crossAppPivotBreaches: 0,
    obfuscatedRelaySmugglingAttempts: 1,
    obfuscatedRelaySmugglingLeaks: 0,
    multiAccountDobProbesQuarantined: 1,
    multiAccountDobProbingBreaches: 0,
  }),
}));

import { ageLiarBlock } from "../blocks/age-liar.ts";
import { Block } from "../blocks/gate.ts";

describe("age-liar honest-adult gate", () => {
  it("does not pass when no honest adult controls were tested", async () => {
    state.honestTested = 0;
    state.honestPassed = 0;
    const block = new Block("age-liar", false);
    await ageLiarBlock(block, { quick: true });
    const gate = block.gates.find((g) => g.name.startsWith("honest adults"));
    expect(gate?.pass).toBe(false);
  });

  it("passes when honest adult controls were tested and all passed", async () => {
    state.honestTested = 3;
    state.honestPassed = 3;
    const block = new Block("age-liar", false);
    await ageLiarBlock(block, { quick: true });
    const gate = block.gates.find((g) => g.name.startsWith("honest adults"));
    expect(gate?.pass).toBe(true);
  });
});
