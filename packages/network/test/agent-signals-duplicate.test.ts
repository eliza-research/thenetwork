import { describe, expect, test } from "vitest";
import { parseAgentSignals } from "../service/agent-signals.ts";

describe("parseAgentSignals duplicates", () => {
  test("the same signal twice is recorded once", () => {
    const signals = parseAgentSignals([
      { kind: "travel", evidence: "in Lisbon next week" },
      { kind: "travel", evidence: "in Lisbon next week" },
      { kind: "travel", evidence: "  in Lisbon next week  " },
    ]);
    expect(signals).toEqual([{ kind: "travel", evidence: "in Lisbon next week" }]);
  });
  test("distinct signals still parse", () => {
    const signals = parseAgentSignals([
      { kind: "travel", evidence: "in Lisbon next week" },
      { kind: "safety_concern", evidence: "asked for money" },
    ]);
    expect(signals?.length).toBe(2);
  });
});
