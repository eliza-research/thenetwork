import { describe, expect, test } from "vitest";
import { relayItem } from "../src/relay.ts";

const at = 1_700_000_000_000;
const row = (itemId: string) => ({ itemId, opportunityId: "op1", app: "friendship", kind: "text", from: "a", to: "b",
  at: at - 1000, decision: "pass", reasons: [], photoCount: 0, contactShared: false, ageSignal: false, policy: "relay-1.0.0" });
const send = (history: unknown[]) => relayItem(
  { id: "new", kind: "text", from: "a", to: "b", at, text: "hello there" } as never,
  { now: at, blocked: false, history,
    opportunity: { id: "op1", app: "friendship", participants: ["a", "b"], acceptedBy: ["a", "b"], status: "mutual" },
    sender: { id: "a", firstName: "A", age: 30 }, recipient: { id: "b", firstName: "B", age: 30 } } as never,
);

describe("relay history duplicates", () => {
  test("copies of one row do not trip the burst cap", () => {
    expect(send(Array.from({ length: 6 }, () => row("same"))).reasons).not.toContain("rate:burst");
  });
  test("six distinct rows still trip the burst cap", () => {
    expect(send(Array.from({ length: 6 }, (_, i) => row(`h${i}`))).reasons).toContain("rate:burst");
  });
});
