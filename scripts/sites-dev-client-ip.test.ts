import { describe, expect, test } from "vitest";
import { resolveDevClientIp } from "./sites-dev.ts";

const env = { PLATFORM_DEV_TEST_IP_HEADER: "1", PLATFORM_ENV: "dev" } as never;
const req = (ip: string) => new Request("http://localhost/", { headers: { "x-test-client-ip": ip } });

describe("dev test client IP", () => {
  test("loopback addresses beyond 127.0.0.x are honoured", () => {
    expect(resolveDevClientIp(req("127.0.1.1"), env)).toBe("127.0.1.1");
    expect(resolveDevClientIp(req("127.1.2.3"), env)).toBe("127.1.2.3");
    expect(resolveDevClientIp(req("127.255.255.254"), env)).toBe("127.255.255.254");
  });
  test("non-loopback and malformed spellings fall back", () => {
    expect(resolveDevClientIp(req("127.0.0.1"), env)).toBe("127.0.0.1");
    expect(resolveDevClientIp(req("128.0.0.1"), env)).toBe("127.0.0.1");
    expect(resolveDevClientIp(req("127.0.0.0"), env)).toBe("127.0.0.1");
    expect(resolveDevClientIp(req("127.0.0.255"), env)).toBe("127.0.0.1");
    expect(resolveDevClientIp(req("127.000.0.1"), env)).toBe("127.0.0.1");
    expect(resolveDevClientIp(req("127.0.0.256"), env)).toBe("127.0.0.1");
    expect(resolveDevClientIp(req("10.0.0.1"), env)).toBe("127.0.0.1");
  });
});
