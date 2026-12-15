import { describe, expect, test } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";

describe("cap-abuse-after-removal", () => {
  test("cap-abuse-after-removal", () => {
    const joined = (l: CapitalLedger, id: string, t: number) => l.record({ id: `join-${id}`, t, type: "member_joined", member: id, age: 30 } as never);
    const l = new CapitalLedger(); joined(l, "a", 1);
    l.record({ id: "rm", t: 2, type: "member_removed", member: "a", reason: "left" } as never);
    expect(l.record({ id: "ab", t: 3, type: "abuse_confirmed", member: "a", kind: "spam" } as never)).toEqual([]);
  });
});
