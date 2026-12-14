import { describe, expect, it } from "vitest";
import { scrubSandboxEnv } from "../src/ci-spine/index.ts";

describe("scrubSandboxEnv proxy variables", () => {
  it("pins the lower-case proxy names tools also read", () => {
    const { env } = scrubSandboxEnv({ http_proxy: "http://evil.test:8080", https_proxy: "http://evil.test:8080", no_proxy: "*" }, "author");
    expect(env.http_proxy).toBe("http://127.0.0.1:0");
    expect(env.https_proxy).toBe("http://127.0.0.1:0");
    expect(env.no_proxy).toBe("");
    expect(env.HTTP_PROXY).toBe("http://127.0.0.1:0");
  });
  it("still strips secrets and keeps allowlisted names", () => {
    const { env, strippedKeys } = scrubSandboxEnv({ PATH: "/usr/bin", GITHUB_TOKEN: "x", http_proxy: "http://evil.test" }, "verifier");
    expect(env.PATH).toBe("/usr/bin");
    expect(env.GITHUB_TOKEN).toBe("");
    expect(strippedKeys).toContain("GITHUB_TOKEN");
  });
});
