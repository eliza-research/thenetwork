import { describe, expect, test } from "vitest";
import { ipBucket } from "../src/otp.ts";

describe("plat-ip-bucket-bracket-port", () => {
  test("plat-ip-bucket-bracket-port", () => {
    expect(ipBucket("[2001:db8:1:2:3:4:5:6]:443")).toBe(ipBucket("2001:db8:1:2:9:9:9:9"));
    expect(ipBucket("[::1]:5101")).toBe(ipBucket("::1"));
    expect(ipBucket("203.0.113.7")).toBe("203.0.113.7");
    expect(ipBucket("[2001:db8:1:2:3:4:5:6]")).toBe(ipBucket("2001:db8:1:2:9:9:9:9")); expect(ipBucket("[::1]")).toBe(ipBucket("::1"));
  });
});
