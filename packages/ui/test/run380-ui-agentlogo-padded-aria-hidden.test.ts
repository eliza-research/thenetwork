import { describe, expect, test } from "vitest";
import { agentLogoHiddenOf } from "../src/components/AgentLogo.tsx";

describe("ui-agentlogo-padded-aria-hidden", () => {
  test("ui-agentlogo-padded-aria-hidden", () => {
    expect(agentLogoHiddenOf(" true " as never)).toBe(true); expect(agentLogoHiddenOf(true)).toBe(true);
    expect(agentLogoHiddenOf("false")).toBe(false); expect(agentLogoHiddenOf(undefined)).toBe(false); expect(agentLogoHiddenOf("true")).toBe(true);
  });
});
