import { describe, expect, test } from "vitest";
import { parseAgentSignals } from "../service/agent-signals.ts";

describe("agent signal evidence trim", () => {
  test("padded evidence is stored without its padding", () => {
    expect(parseAgentSignals([{ kind: "travel", evidence: "  away next week  " }]))
      .toEqual([{ kind: "travel", evidence: "away next week" }]);
    expect(parseAgentSignals([{ kind: "travel", evidence: "away" }]))
      .toEqual([{ kind: "travel", evidence: "away" }]);
    expect(parseAgentSignals([{ kind: "travel", evidence: "   " }])).toBeUndefined();
  });
});
