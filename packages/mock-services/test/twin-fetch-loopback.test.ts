import { describe, expect, it } from "vitest";
import { isLoopbackUrl, resolveTwinBaseUrl } from "../src/twin-fetch.ts";
describe("twin loopback hosts", () => {
  it("accepts localhost. and the 127/8 block, rejects lookalikes", () => {
    expect(isLoopbackUrl("http://localhost.:4900/")).toBe(true);
    expect(isLoopbackUrl("http://127.0.0.2:4900/")).toBe(true);
    expect(isLoopbackUrl("http://127.0.0.1.evil.example/")).toBe(false);
    expect(isLoopbackUrl("http://128.0.0.1/")).toBe(false);
  });
  it("a blank explicit base falls back to the env base", () => {
    const env = { NODE_ENV: "test", MOCK_SERVICES_URL: "http://127.0.0.1:4900/" };
    expect(resolveTwinBaseUrl(env, " ")).toBe("http://127.0.0.1:4900");
  });
});
