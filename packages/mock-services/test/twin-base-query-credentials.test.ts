import { describe, expect, test } from "vitest";
import { resolveTwinBaseUrl } from "../src/twin-fetch.ts";

const env = { PLATFORM_ENV: "dev" };

describe("resolveTwinBaseUrl query, fragment and credentials", () => {
  test("a base carrying a query, fragment or credentials is refused", () => {
    expect(resolveTwinBaseUrl(env, "http://localhost:4317?x=1")).toBeNull();
    expect(resolveTwinBaseUrl(env, "http://localhost:4317#frag")).toBeNull();
    expect(resolveTwinBaseUrl(env, "http://user:pass@localhost:4317")).toBeNull();
  });

  test("a plain loopback base, a path prefix and remote or deployed refusals keep their reading", () => {
    expect(resolveTwinBaseUrl(env, "http://localhost:4317/")).toBe("http://localhost:4317");
    expect(resolveTwinBaseUrl(env, "http://localhost:4317/base")).toBe("http://localhost:4317/base");
    expect(resolveTwinBaseUrl(env, "https://example.com")).toBeNull();
    expect(resolveTwinBaseUrl({ PLATFORM_ENV: "production" }, "http://localhost:4317")).toBeNull();
  });
});
