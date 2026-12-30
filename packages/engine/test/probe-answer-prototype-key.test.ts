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

  test.each(["__proto__", "hasOwnProperty"])("non-participant %s cannot reveal a pair flow", (id) => {
    let flow = attention.startProbeFlow({ id: "p3", participants: ["alice", "bob"], roles: { alice: "guest", bob: "guest" } });
    flow = attention.recordProbeAnswer(flow, flow.first, true);
    const after = attention.recordProbeAnswer(flow, id, true);
    expect(after).toBe(flow);
    expect(after.stage).not.toBe("revealed");
    expect(attention.revealFor(after, id, x => `name:${x}`)).toBeNull();
  });

  test.each(["__proto__", "hasOwnProperty"])("real participant %s can still answer and reveal", (id) => {
    let flow = attention.startProbeFlow({ id: "p4", participants: [id, "bob"], roles: { [id]: "guest", bob: "guest" } });
    expect(Object.hasOwn(flow.answers, id)).toBe(true);
    flow = attention.recordProbeAnswer(flow, id, true);
    expect(flow.answers[id]).toBe("yes");
    flow = attention.recordProbeAnswer(flow, "bob", true);
    expect(flow.stage).toBe("revealed");
    expect(attention.revealFor(flow, id, x => `name:${x}`)).toEqual({ names: ["name:bob"] });
    expect(attention.revealFor(flow, "bob", x => `name:${x}`)).toEqual({ names: [`name:${id}`] });
  });

  test("duplicate participants are deduped before quorum and partners are derived", () => {
    let flow = attention.startProbeFlow({ id: "g2", participants: ["a", "a", "a", "b", "c"], roles: { a: "guest", b: "guest", c: "guest" } });
    expect(flow.group).toBe(true);
    expect(flow.partners).toEqual(["b", "c"]);
    expect(Object.keys(flow.answers).sort()).toEqual(["a", "b", "c"]);
    expect(flow.quorum).toBeLessThanOrEqual(Object.keys(flow.answers).length);
    flow = attention.recordProbeAnswer(flow, "a", true);
    flow = attention.recordProbeAnswer(flow, "b", true);
    expect(flow.stage).not.toBe("revealed");
    flow = attention.recordProbeAnswer(flow, "c", true);
    expect(flow.stage).toBe("revealed");
  });

  test("a duplicated pair participant is one solo participant, with nobody to reveal", () => {
    let flow = attention.startProbeFlow({ id: "p5", participants: ["alice", "alice"], roles: { alice: "guest" } }, { parallel: true });
    expect(flow.group).toBe(false);
    expect(flow.partners).toEqual([]);
    expect(Object.keys(flow.answers)).toEqual(["alice"]);
    flow = attention.recordProbeAnswer(flow, "alice", true);
    expect(flow.stage).toBe("revealed");
    expect(attention.revealFor(flow, "alice", x => `name:${x}`)).toEqual({ names: [] });
  });

  test("revealFor requires an own yes, not an inherited one", () => {
    const answers = Object.assign(Object.create({ mallory: "yes" }), { alice: "yes", bob: "yes" });
    const flow = {
      proposalId: "p6", first: "alice", partners: ["bob"], group: false, quorum: 2,
      answers, stage: "revealed",
    } as attention.ProbeFlow;
    expect(attention.revealFor(flow, "mallory", x => `name:${x}`)).toBeNull();
    expect(attention.revealFor(flow, "alice", x => `name:${x}`)).toEqual({ names: ["name:bob"] });
  });

  test("a JSON-restored flow keeps the participant guard", () => {
    let flow = attention.startProbeFlow({ id: "p7", participants: ["__proto__", "bob"], roles: { ["__proto__"]: "guest", bob: "guest" } });
    flow = attention.recordProbeAnswer(flow, "__proto__", true);
    const restored = JSON.parse(JSON.stringify(flow)) as attention.ProbeFlow;
    expect(Object.hasOwn(restored.answers, "__proto__")).toBe(true);
    expect(restored.answers["__proto__"]).toBe("yes");
    expect(attention.recordProbeAnswer(restored, "toString", true)).toBe(restored);
    expect(attention.recordProbeAnswer(restored, "hasOwnProperty", true)).toBe(restored);
    const revealed = attention.recordProbeAnswer(restored, "bob", true);
    expect(revealed.stage).toBe("revealed");
    expect(attention.revealFor(revealed, "__proto__", x => `name:${x}`)).toEqual({ names: ["name:bob"] });
  });

  test("real participants still reveal on mutual yes", () => {
    let flow = attention.startProbeFlow({ id: "p2", participants: ["alice", "bob"], roles: { alice: "guest", bob: "guest" } });
    flow = attention.recordProbeAnswer(flow, flow.first, true);
    flow = attention.recordProbeAnswer(flow, flow.partners[0]!, true);
    expect(flow.stage).toBe("revealed");
  });
});
