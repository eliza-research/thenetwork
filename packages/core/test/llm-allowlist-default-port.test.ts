import { describe, expect, test } from "vitest";
import { resolveLlmBaseUrl } from "../src/llm.ts";

const fallback = "https://api.example.com/v1";
const env = (allowlist: string) => ({ LLM_SELF_HOSTED_ALLOWLIST: allowlist }) as never;

describe("resolveLlmBaseUrl allowlist ports", () => {
  test("a default-port entry allows the default-port URL", () => {
    expect(resolveLlmBaseUrl("https://llm.example.com/v1", fallback, env("llm.example.com:443"))).toBe("https://llm.example.com/v1");
    expect(resolveLlmBaseUrl("https://llm.example.com:443/v1", fallback, env("llm.example.com:443"))).toBe("https://llm.example.com/v1");
    expect(resolveLlmBaseUrl("https://llm.example.com/v1", fallback, env("llm.example.com"))).toBe("https://llm.example.com/v1");
  });

  test("a non-default port entry still pins its port", () => {
    expect(resolveLlmBaseUrl("https://llm.example.com/v1", fallback, env("llm.example.com:8443"))).toBe(fallback);
    expect(resolveLlmBaseUrl("https://llm.example.com:8443/v1", fallback, env("llm.example.com:8443"))).toBe("https://llm.example.com:8443/v1");
    expect(resolveLlmBaseUrl("https://other.example.com/v1", fallback, env("llm.example.com:443"))).toBe(fallback);
  });
});
