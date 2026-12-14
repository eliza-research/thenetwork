import { describe, expect, test } from "vitest";
import { resolveLlmBaseUrl } from "../src/llm.ts";

const DEFAULT = "https://api.example.com/v1";

describe("resolveLlmBaseUrl trailing-dot host", () => {
  test("the default host spelled with a trailing dot keeps its path", () => {
    expect(resolveLlmBaseUrl("https://api.example.com./custom", DEFAULT, {})).toBe("https://api.example.com/custom");
    expect(resolveLlmBaseUrl("https://API.EXAMPLE.COM./custom/", DEFAULT, {})).toBe("https://api.example.com/custom");
    expect(resolveLlmBaseUrl("https://api.example.com/custom", DEFAULT, {})).toBe("https://api.example.com/custom");
  });

  test("other hosts and credentialled URLs still fall back", () => {
    expect(resolveLlmBaseUrl("https://other.example.com./custom", DEFAULT, {})).toBe(DEFAULT);
    expect(resolveLlmBaseUrl("https://user:pass@api.example.com./custom", DEFAULT, {})).toBe(DEFAULT);
    expect(resolveLlmBaseUrl("https://api.example.com./custom?key=1", DEFAULT, {})).toBe(DEFAULT);
  });
});
