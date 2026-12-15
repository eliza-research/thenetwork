import { describe, expect, test } from "vitest";
import { ASK_KINDS, NEVER_REPLY, SLOT_KINDS } from "../src/outreach.ts";

describe("net-outreach-kind-sets-locked", () => {
  test("net-outreach-kind-sets-locked", () => {
    expect(() => (ASK_KINDS as Set<string>).add("reply")).toThrow();
    expect(() => (SLOT_KINDS as Set<string>).delete("growth")).toThrow();
    expect(() => (NEVER_REPLY as Set<string>).clear()).toThrow();
    expect(ASK_KINDS.has("growth")).toBe(true);
  });
});
