import { describe, expect, test } from "vitest";
import { assertSandboxNetworkBlocked } from "../src/ci-spine/index.ts";

describe("corp-ci-blocked-url-redaction", () => {
  test("corp-ci-blocked-url-redaction", () => {
    const res = assertSandboxNetworkBlocked("https://user:s3cret@api.example.com/v1?token=abc123"); expect(res.reason).not.toContain("s3cret"); expect(res.reason).not.toContain("abc123"); expect(res.reason).toContain("api.example.com/v1");
    expect(assertSandboxNetworkBlocked("https://api.example.com/v1").reason).toContain("https://api.example.com/v1");
  });
});
