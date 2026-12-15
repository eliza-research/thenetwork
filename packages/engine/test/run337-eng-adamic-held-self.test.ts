import { describe, expect, test } from "vitest";
import { computeAdamicAdar } from "../src/leiden.ts";

describe("eng-adamic-held-self", () => {
  test("eng-adamic-held-self", () => {
    const positive = new Map([["alice", new Map([["carol", 0.9]])], ["carol", new Map([["alice", 0.9], ["bob", 0.8]])], ["bob", new Map([["carol", 0.8]])]]) as never;
    const ids = ["alice", "bob", "carol"] as never[]; const none = new Set<string>();
    expect(computeAdamicAdar(ids, positive, new Set(["alice"]) as never, none as never, none as never, none).has("alice" as never)).toBe(false);
    expect(computeAdamicAdar(ids, positive, none as never, new Set(["alice"]) as never, none as never, none).has("alice" as never)).toBe(false);
    expect(computeAdamicAdar(ids, positive, none as never, none as never, none as never, none).get("alice" as never)?.has("bob" as never)).toBe(true);
  });
});
