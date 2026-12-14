import { describe, expect, test } from "vitest";
import { scrubSandboxEnv } from "../src/ci-spine/index.ts";

describe("corp-ci-scrub-role", () => {
  test("corp-ci-scrub-role", () => {
    expect(() => scrubSandboxEnv({}, "admin" as never)).toThrow("unknown sandbox role");
    expect(scrubSandboxEnv({}, "author").role).toBe("author");
  });
});
