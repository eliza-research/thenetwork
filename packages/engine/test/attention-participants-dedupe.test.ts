import { describe, expect, test } from "vitest";
import { itemsForProposal, startProbeFlow } from "../src/attention.ts";
const proposal = { id: "prop1", participants: ["a", "a", "b"], category: "coffee", score: 0.5, kind: "intro" } as never;
describe("attention duplicate participants", () => {
  test("a duplicated member is one participant, not a group", () => {
    const items = itemsForProposal(proposal, { now: 1000 });
    expect(items).toHaveLength(1);
    expect(items[0]?.kind).toBe("intro_probe");
    expect(items[0]?.others).toEqual(["b"]);
    const flow = startProbeFlow(proposal);
    expect(flow.group).toBe(false);
    expect(flow.quorum).toBe(2);
    expect(flow.partners).toEqual(["b"]);
    expect(Object.keys(flow.answers).sort()).toEqual(["a", "b"]);
  });
});
