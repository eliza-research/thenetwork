import { describe, expect, test } from "vitest";
import { ipBucket } from "../src/otp.ts";

describe("platform-ipbucket-leading-zero", () => {
  test("platform-ipbucket-leading-zero", () => {
    expect(ipBucket("010.0.0.1")).toBe(ipBucket("999.1.1.1"));
    expect(ipBucket("10.0.0.1")).toBe("10.0.0.1");
  });
});
