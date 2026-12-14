import { describe, expect, test } from "vitest";
import { ipBucket } from "../src/otp.ts";

describe("plat-ip-bucket-blank", () => {
  test("plat-ip-bucket-blank", () => {
    expect(ipBucket(" ")).toBe("unknown"); expect(ipBucket("")).toBe(ipBucket(" Unknown "));
    expect(ipBucket("198.51.100.1")).toBe("198.51.100.1");
  });
});
