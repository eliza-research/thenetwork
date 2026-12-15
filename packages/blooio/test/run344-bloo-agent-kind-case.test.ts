import { describe, expect, test } from "vitest";
import { isAgentInitiated } from "../src/outbound-queue.ts";

describe("bloo-agent-kind-case", () => {
  test("bloo-agent-kind-case", () => {
    expect(isAgentInitiated(" Reply " as never)).toBe(false);
    expect(isAgentInitiated("Compliance" as never)).toBe(false);
    expect(isAgentInitiated("proactive")).toBe(true);
    expect(isAgentInitiated("safety")).toBe(true);
  });
});
