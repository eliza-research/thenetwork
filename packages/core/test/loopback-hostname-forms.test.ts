import { describe, expect, it } from "vitest";
import { devLoopbackUrl, isLoopbackHostname, resolvePublicHttpsUrl } from "../src/dev-loopback.ts";

describe("isLoopbackHostname forms", () => {
  it("reads the whole 127/8 block and localhost spellings as loopback", () => {
    expect(isLoopbackHostname("127.0.0.2")).toBe(true);
    expect(isLoopbackHostname("127.1.2.3")).toBe(true);
    expect(isLoopbackHostname("localhost.")).toBe(true);
    expect(isLoopbackHostname("app.localhost")).toBe(true);
    expect(isLoopbackHostname("127.0.0.1")).toBe(true);
  });
  it("keeps wildcard binds out of dev overrides and loopback hosts out of deployed URLs", () => {
    const env = { PLATFORM_ENV: "dev" };
    for (const url of ["http://0.0.0.0:4848", "https://0.0.0.0:4848"]) {
      expect(devLoopbackUrl(url, env)).toBeUndefined();
      expect(resolvePublicHttpsUrl(url, { allowDevLoopback: true, env })).toBeUndefined();
    }
    expect(devLoopbackUrl("http://127.1.2.3:4848", env)).toBeDefined();
    expect(devLoopbackUrl("http://app.localhost:4848", { PLATFORM_ENV: "production" })).toBeUndefined();
  });
  it("does not read public or look-alike hosts as loopback", () => {
    expect(isLoopbackHostname("0.0.0.0")).toBe(false);
    expect(isLoopbackHostname("128.0.0.1")).toBe(false);
    expect(isLoopbackHostname("localhost.example.com")).toBe(false);
    expect(isLoopbackHostname("example.com")).toBe(false);
  });
});
