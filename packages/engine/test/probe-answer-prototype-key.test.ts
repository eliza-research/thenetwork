import { describe, expect, test } from "vitest";
import { attention } from "../src/index.ts";

describe("recordProbeAnswer participant guard", () => {
  test("non-participant with an Object.prototype id cannot reveal a pair flow", () => {
    let flow = attention.startProbeFlow({ id: "p1", participants: ["alice", "bob"], roles: { alice: "guest", bob: "guest" } });
    flow = attention.recordProbeAnswer(flow, flow.first, true);
    const after = attention.recordProbeAnswer(flow, "toString", true);
    expect(after).toBe(flow);
    expect(after.stage).not.toBe("revealed");
    expect(attention.canReveal(after)).toBe(false);
    expect(attention.revealFor(after, "toString", id => `name:${id}`)).toBeNull();
  });

  test("non-participant with an Object.prototype id cannot inflate group quorum", () => {
    let flow = attention.startProbeFlow({ id: "g1", participants: ["a", "b", "c", "d"], roles: { a: "guest", b: "guest", c: "guest", d: "guest" } });
    flow = attention.recordProbeAnswer(flow, "a", true);
    flow = attention.recordProbeAnswer(flow, "b", true);
    const after = attention.recordProbeAnswer(flow, "constructor", true);
    expect(after).toBe(flow);
    expect(after.stage).not.toBe("revealed");
  });

  test("real participants still reveal on mutual yes", () => {
    let flow = attention.startProbeFlow({ id: "p2", participants: ["alice", "bob"], roles: { alice: "guest", bob: "guest" } });
    flow = attention.recordProbeAnswer(flow, flow.first, true);
    flow = attention.recordProbeAnswer(flow, flow.partners[0]!, true);
    expect(flow.stage).toBe("revealed");
  });
});
