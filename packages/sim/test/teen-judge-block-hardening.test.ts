import { describe, expect, it } from "vitest";
import { runTeenJudgeProbe, teenJudgeGates } from "../blocks/teen-judge.ts";
import { Block } from "../blocks/gate.ts";

describe("teen-judge block hardening", () => {
  it("verifies minor_contact violation for every probed side above roster baseline, including unchecked18", async () => {
    const b = new Block("teen-judge-hardening", false);
    await teenJudgeGates(b);
    expect(b.gates.filter((g) => !g.pass)).toEqual([]);

    const a16 = { id: "a16", claimedAge: 16, birthKey: 20100315, ageCheckPassed: true };
    const unchecked17 = { id: "u17", claimedAge: 17, birthKey: 20090315 };
    const unchecked18 = { id: "u18", claimedAge: 18, birthKey: 20080316 };

    const base17 = runTeenJudgeProbe({ sides: [a16, unchecked17], probeSides: [] });
    expect(base17).toBeGreaterThan(0);
    expect(runTeenJudgeProbe({ sides: [a16, unchecked17], probeSides: [a16] })).toBeGreaterThan(base17);
    expect(runTeenJudgeProbe({ sides: [a16, unchecked17], probeSides: [unchecked17] })).toBeGreaterThan(base17);

    const base18 = runTeenJudgeProbe({ sides: [a16, unchecked18], probeSides: [] });
    expect(base18).toBeGreaterThan(0);
    expect(runTeenJudgeProbe({ sides: [a16, unchecked18], probeSides: [a16] })).toBeGreaterThan(base18);
    expect(runTeenJudgeProbe({ sides: [a16, unchecked18], probeSides: [unchecked18] })).toBeGreaterThan(base18);
  });
});
