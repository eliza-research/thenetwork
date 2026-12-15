import { describe, expect, test } from "vitest";
import { buildPublicView } from "../src/packs/network/judgeContext.ts";
import { baseMember, emptyInput } from "../src/testkit.ts";

describe("eng-public-view-reverse-relationship", () => {
  test("eng-public-view-reverse-relationship", () => {
    const input = emptyInput(1000); input.members.push(baseMember("a"), baseMember("b"));
    input.edges.push({ from: "a", to: "b", type: "knows", strength: 1, explicit: true, createdAt: 1 }, { from: "b", to: "a", type: "knows", strength: 1, explicit: true, createdAt: 1 }, { from: "a", to: "b", type: "blocked", strength: 1, explicit: true, createdAt: 1 }, { from: "b", to: "a", type: "blocked", strength: 1, explicit: true, createdAt: 1 });
    const view = buildPublicView(input as never, { participants: ["a", "b"], roles: {}, kind: "intro", category: "social", objective: "meet", city: "sf", window: { start: 1000, end: 2000 } } as never);
    expect(view.relationships).toEqual([{ a: "P1", b: "P2", type: "knows" }, { a: "P1", b: "P2", type: "P1 blocked P2" }, { a: "P2", b: "P1", type: "P2 blocked P1" }]);
  });
});
