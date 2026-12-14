import { describe, expect, test } from "vitest";
import { isAgentSurface, isAssistant, isLocalAgentSurface, type Surface } from "../src/types.ts";

const surface = (v: string) => v as Surface;

describe("agent surface spelling forms", () => {
  test("hyphen, space and capitalised spellings read as the agent surface they name", () => {
    expect(isLocalAgentSurface(surface("local-agent"))).toBe(true);
    expect(isAgentSurface(surface("Local Agent"))).toBe(true);
    expect(isAssistant(surface(" ChatGPT "))).toBe(true);
    expect(isAgentSurface(surface("CLAUDE"))).toBe(true);
  });

  test("plain surfaces and non-agent surfaces keep their reading", () => {
    expect(isAgentSurface(surface("local_agent"))).toBe(true);
    expect(isAgentSurface(surface("grok"))).toBe(true);
    expect(isAgentSurface(surface("sms"))).toBe(false);
    expect(isAgentSurface(surface("web"))).toBe(false);
    expect(isAssistant(surface("local_agent"))).toBe(false);
  });
});
