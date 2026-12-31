import { describe, expect, test } from "vitest";
import { devLoopbackUrl, isLoopbackHostname } from "../src/dev-loopback.ts";

describe("isLoopbackHostname empty labels", () => {
  test("a leading or doubled dot before localhost is not loopback", () => {
    expect(isLoopbackHostname(".localhost")).toBe(false);
    expect(isLoopbackHostname("a..localhost")).toBe(false);
    expect(isLoopbackHostname("..localhost")).toBe(false);
  });

  test("real localhost names still read as loopback", () => {
    expect(isLoopbackHostname("localhost")).toBe(true);
    expect(isLoopbackHostname("app.localhost")).toBe(true);
    expect(isLoopbackHostname("a.b.localhost")).toBe(true);
    expect(isLoopbackHostname("127.0.0.2")).toBe(true);
  });

  test("a dev override on an empty-label host is refused", () => {
    const env = { PLATFORM_ENV: "dev" };
    expect(devLoopbackUrl("http://.localhost:3000", env)).toBeUndefined();
    expect(devLoopbackUrl("http://app.localhost:3000", env)).toBe("http://app.localhost:3000");
  });
});
