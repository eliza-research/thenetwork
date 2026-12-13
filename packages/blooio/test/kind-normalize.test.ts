import { describe, expect, it } from "vitest";
import { isAgentInitiated, type MessageKind } from "../src/outbound-queue.ts";
describe("isAgentInitiated spelling", () => {
  it("padded or upper-case reply/compliance are not agent-initiated", () => {
    expect(isAgentInitiated(" Reply " as MessageKind)).toBe(false);
    expect(isAgentInitiated("COMPLIANCE" as MessageKind)).toBe(false);
    expect(isAgentInitiated("proactive")).toBe(true);
  });
});
