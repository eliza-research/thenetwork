import { describe, expect, test } from "vitest";
import { parseProvider, providerKeyPresent } from "../src/llm.ts";

describe("parseProvider", () => {
  test("the hyphenated spelling of the self-hosted provider names it", () => {
    expect(parseProvider("self-hosted")).toBe("self_hosted");
    expect(parseProvider("Self-Hosted")).toBe("self_hosted");
    expect(parseProvider("self hosted")).toBe("self_hosted");
  });

  test("canonical names are unchanged and unknown names still throw", () => {
    expect(parseProvider("self_hosted")).toBe("self_hosted");
    expect(parseProvider(" Surplus ")).toBe("surplus");
    expect(() => parseProvider("selfhosted")).toThrow(/Unknown LLM provider/);
    expect(() => parseProvider("anthropic")).toThrow(/Unknown LLM provider/);
  });

  test("providerKeyPresent reads the hyphenated spelling as the same provider", () => {
    expect(providerKeyPresent({}, "self-hosted")).toBe("missing");
    expect(providerKeyPresent({}, "anthropic")).toBe("unknown");
  });
});
