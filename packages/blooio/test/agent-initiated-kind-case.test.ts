import { describe, expect, test } from "vitest";
import { isAgentInitiated, type MessageKind } from "../src/outbound-queue.ts";

const kind = (v: string) => v as MessageKind;

describe("isAgentInitiated kind case forms", () => {
  test("capitalised and padded reply and compliance kinds keep their exemption", () => {
    expect(isAgentInitiated(kind("Reply"))).toBe(false);
    expect(isAgentInitiated(kind(" COMPLIANCE "))).toBe(false);
    expect(isAgentInitiated(kind("reply"))).toBe(false);
    expect(isAgentInitiated(kind("compliance"))).toBe(false);
  });

  test("agent-started kinds stay agent-initiated in any case", () => {
    expect(isAgentInitiated(kind("Proactive"))).toBe(true);
    expect(isAgentInitiated(kind("SAFETY"))).toBe(true);
    expect(isAgentInitiated(kind("transactional"))).toBe(true);
    expect(isAgentInitiated(kind("unknown_kind"))).toBe(true);
  });
});
