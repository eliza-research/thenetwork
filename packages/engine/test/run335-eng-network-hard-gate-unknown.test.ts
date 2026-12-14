import { describe, expect, test } from "vitest";
import { networkHardGate } from "../src/packs/network/rules.ts";

describe("eng-network-hard-gate-unknown", () => {
  test("eng-network-hard-gate-unknown", () => {
    const w = { get: (id: string) => id === "a" ? { m: { prefs: { romanceOptIn: true, categoriesOptIn: ["social"] } } } : undefined };
    expect(networkHardGate(w, { participants: ["a", "ghost"], category: "social" })).toBe("unknown_member");
    expect(networkHardGate(w, { participants: ["a"], category: "social" })).toBeNull();
  });
});
