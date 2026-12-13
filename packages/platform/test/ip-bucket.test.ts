import { describe, expect, test } from "vitest";
import { APPS } from "../src/apps.ts";
import { ipBucket, OtpService } from "../src/otp.ts";
import { MemoryPeopleStore } from "../src/store.ts";

describe("ipBucket", () => {
  test("maps canonical hex and expanded IPv4-mapped IPv6 addresses to their IPv4 bucket without colliding", () => {
    const formsOf198 = [
      "198.51.100.1",
      " 198.51.100.1 ",
      "::ffff:198.51.100.1",
      "::FFFF:198.51.100.1",
      "[::ffff:198.51.100.1]",
      "::ffff:c633:6401",
      "::FFFF:C633:6401",
      "[::ffff:c633:6401]",
      "[::ffff:c633:6401%eth0]",
      "0:0:0:0:0:ffff:198.51.100.1",
      "0000:0000:0000:0000:0000:ffff:198.51.100.1",
      "0:0:0:0:0:ffff:c633:6401",
      "0000:0000:0000:0000:0000:ffff:c633:6401",
      "0::ffff:198.51.100.1",
      "0::ffff:c633:6401",
    ];
    for (const ip of formsOf198) {
      expect(ipBucket(ip), ip).toBe("198.51.100.1");
    }

    // Distinct IPv4-mapped hex addresses must not collapse into 0:0:0:0::/64 or collide with ::1.
    expect(ipBucket("::ffff:cb00:7105")).toBe("203.0.113.5");
    expect(ipBucket("::ffff:0102:0304")).toBe("1.2.3.4");
    expect(ipBucket("::1")).toBe("0:0:0:0::/64");
    expect(ipBucket("::")).toBe("0:0:0:0::/64");
  });

  test("buckets IPv6 addresses with embedded IPv4 tails into their true /64 prefix", () => {
    expect(ipBucket("2001:db8:1:2:3:4:198.51.100.1")).toBe("2001:db8:1:2::/64");
    expect(ipBucket("2001:db8:1:2:3:4:198.51.100.2")).toBe("2001:db8:1:2::/64");
    expect(ipBucket("2001:db8:1:2::198.51.100.1")).toBe("2001:db8:1:2::/64");
    expect(ipBucket("2001:db8::1:2:3:198.51.100.1")).toBe("2001:db8:0:1::/64");
    expect(ipBucket("64:ff9b::198.51.100.1")).toBe("198.51.100.1");
    expect(ipBucket("64:ff9b::cb00:7105")).toBe("203.0.113.5");
    expect(ipBucket("64:ff9b:0:0:0:0:c633:6401")).toBe("198.51.100.1");
    expect(ipBucket("64:ff9b:1::198.51.100.1")).toBe("64:ff9b:1:0::/64");
    expect(ipBucket("2001:0DB8:0001:0002:abcd:ef01:2345:6789")).toBe("2001:db8:1:2::/64");
    expect(ipBucket("[2001:db8:1:2::1]")).toBe("2001:db8:1:2::/64");
    expect(ipBucket("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
    expect(ipBucket("fe80::1%eth0.100")).toBe("fe80:0:0:0::/64");
  });

  test("does not mis-bucket malformed IPv4/IPv6 inputs or strip non-IP identifiers", () => {
    for (const raw of [
      "2001:db8::1::2",
      "2001:db8:1:2.3.4.5::1",
      "2001:db8:1:2:3:4::5:6",
      "2001:db8:1:2:3:4:5:6::",
      "2001:db8:1:2:3:4::198.51.100.1",
      "2001:db8:1:2:3:4:5:198.51.100.1",
      ":::1",
      "1:::2",
      "00001:db8::1",
      "::ffff:999.1.2.3",
      "::ffff:01.2.3.4",
      "unknown",
      "staff:admin-1",
      "staff:admin%2",
    ]) {
      expect(ipBucket(raw), raw).toBe(raw);
    }
  });
});

describe("OtpService per-IP rate limiting across IPv4-mapped and embedded-IPv4 IPv6 forms", () => {
  test("shares one bucket across IPv4 and IPv4-mapped IPv6 encodings without penalizing unrelated IPv4 clients", async () => {
    const store = new MemoryPeopleStore();
    let t = Date.UTC(2026, 9, 9, 15, 0, 0);
    const otp = new OtpService(
      store,
      { name: "fake", send: async () => ({ code: "123456" }) },
      { hashKey: "test-hash-key", now: () => t, limits: { perIpPerHour: 2 } },
    );

    expect((await otp.start(APPS.slop, "+13125550101", "198.51.100.1", false)).ok).toBe(true);
    expect((await otp.start(APPS.slop, "+13125550102", "::ffff:c633:6401", false)).ok).toBe(true);
    // Third send from same IPv4 in expanded IPv4-mapped form must be rate-limited.
    expect(await otp.start(APPS.slop, "+13125550103", "0:0:0:0:0:ffff:198.51.100.1", false)).toMatchObject({
      ok: false,
      error: "rate_limited",
    });
    expect(await otp.start(APPS.slop, "+13125550104", "0::ffff:198.51.100.1", false)).toMatchObject({
      ok: false,
      error: "rate_limited",
    });

    // An unrelated IPv4 client in hex IPv4-mapped notation must NOT share a bucket with 198.51.100.1 or ::1.
    expect((await otp.start(APPS.slop, "+13125550105", "::ffff:cb00:7105", false)).ok).toBe(true);
    expect((await otp.start(APPS.slop, "+13125550106", "::ffff:cb00:7105", false)).ok).toBe(true);
    expect(await otp.start(APPS.slop, "+13125550110", "203.0.113.5", false)).toMatchObject({
      ok: false,
      error: "rate_limited",
    });
    // Exhausting ::ffff:cb00:7105 must not exhaust ::1 (0:0:0:0::/64) or another hex IPv4-mapped client.
    expect((await otp.start(APPS.slop, "+13125550111", "::1", false)).ok).toBe(true);
    expect((await otp.start(APPS.slop, "+13125550112", "::ffff:0102:0304", false)).ok).toBe(true);

    t += 3_600_000;
    // IPv6 /64 client cannot bypass its /64 bucket by encoding the interface id as an embedded IPv4 tail.
    expect((await otp.start(APPS.slop, "+13125550107", "2001:db8:1:2::1", false)).ok).toBe(true);
    expect((await otp.start(APPS.slop, "+13125550108", "2001:db8:1:2:3:4:198.51.100.1", false)).ok).toBe(true);
    expect(await otp.start(APPS.slop, "+13125550109", "2001:db8:1:2:3:4:198.51.100.2", false)).toMatchObject({
      ok: false,
      error: "rate_limited",
    });
  });
});
