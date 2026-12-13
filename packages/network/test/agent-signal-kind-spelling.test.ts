import { describe, expect, test } from "vitest";
import { parseAgentSignals } from "../service/agent-signals.ts";

describe("agent signal kind spelling", () => {
  test("hyphenated, spaced, padded and capitalised kinds canonicalise", () => {
    expect(parseAgentSignals([{ kind: "opt-out", evidence: "stop" }])).toEqual([{ kind: "opt_out", evidence: "stop" }]);
    expect(parseAgentSignals([{ kind: " Safety Concern ", evidence: "worried" }])).toEqual([{ kind: "safety_concern", evidence: "worried" }]);
    expect(parseAgentSignals([{ kind: "travel", evidence: "away" }])).toEqual([{ kind: "travel", evidence: "away" }]);
    expect(parseAgentSignals([{ kind: "unknown", evidence: "x" }])).toBeUndefined();
  });
});
