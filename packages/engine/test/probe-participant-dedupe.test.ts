import { describe, expect, test } from "vitest";
import { opportunityKey, recordProbeAnswer, startProbeFlow } from "../src/attention.ts";
describe("probe participant dedupe", () => {
  test("a duplicated participant does not create an unreachable group quorum", () => {
    const flow = startProbeFlow({ id: "p1", participants: ["a", " a ", "b"] } as never);
    expect(flow.group).toBe(false);
    expect(flow.quorum).toBe(2);
    expect(flow.partners).toEqual(["b"]);
    const yes = recordProbeAnswer(flow, "a" as never, true);
    expect(recordProbeAnswer(yes, "b" as never, true).stage).toBe("revealed");
  });
  test("opportunityKey is padding and duplicate insensitive", () => {
    expect(opportunityKey([" b ", "a", "a"] as never)).toBe("a|b");
  });
});
